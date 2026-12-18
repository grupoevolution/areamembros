/**
 * lib/ops-profile.js — RAIO-X DO PROCESSADOR (dez/2026)
 *
 * O alarme de 17/12 mostrou o app no limite de 1 núcleo com o banco parado: o peso é
 * código do próprio app, e a medição por minuto não diz QUAL código. Aqui o Node se
 * fotografa por alguns segundos (amostragem do V8, a mesma do "Performance" do Chrome)
 * e guarda só o resumo: as funções que mais gastaram processador.
 *
 * Quando roda:
 *   - sozinho, se o app passar de 90% de 1 núcleo por 2 segundos seguidos (no máx. 1 a cada 10 min);
 *   - na virada da hora e da meia hora (10s antes, 25s), se o app estiver com movimento
 *     — é quando os engasgos grandes acontecem;
 *   - a pedido, pelo painel (POST /api/admin/push/ops/profile).
 * Custo: amostra a cada 2 ms só enquanto a foto dura; fora disso, 1 conta por segundo.
 * Nunca roda duas fotos ao mesmo tempo. Guarda 14 dias em ops_profiles.
 */
const path = require('path');
const db = require('../db');
const { logger } = require('./logger');

const ROOT = path.join(__dirname, '..') + path.sep;
const HOT_PCT = 90, HOT_SECS = 2, COOLDOWN_MS = 10 * 60000, KEEP_DAYS = 14;
const CLOCK_MIN_CPU = 35;   // virada da hora: só fotografa se o app estiver trabalhando

let running = false, lastAuto = 0, started = false, lastSecCpu = 0;

function shortUrl(u) {
    if (!u) return '';
    let s = String(u).replace(/^file:\/\//, '');
    if (s.indexOf(ROOT) === 0) s = s.slice(ROOT.length);
    const nm = s.lastIndexOf('node_modules/');
    if (nm !== -1) s = 'nm:' + s.slice(nm + 13);
    return s.slice(-70);
}
const isApp = (file) => !!file && file.indexOf('nm:') !== 0 && file.indexOf('node:') !== 0;

function summarize(profile, secs) {
    const nodes = profile.nodes || [];
    const byId = new Map();
    let total = 0;
    for (const n of nodes) { byId.set(n.id, n); total += n.hitCount || 0; }
    if (!total) return { samples: 0, top: [], app: [], groups: {} };
    const wallMs = (profile.endTime - profile.startTime) / 1000;
    const msPer = wallMs / total;
    const keyOf = (n) => {
        const c = n.callFrame || {};
        const file = shortUrl(c.url);
        return { name: c.functionName || '(anônima)', file, line: (c.lineNumber | 0) + 1, key: (c.functionName || '') + '|' + file + '|' + c.lineNumber };
    };
    // tempo PRÓPRIO por função
    const self = new Map();
    const groups = { ocioso: 0, coletor_de_lixo: 0, app: 0, bibliotecas: 0, node: 0 };
    for (const n of nodes) {
        const h = n.hitCount || 0; if (!h) continue;
        const k = keyOf(n);
        if (k.name === '(idle)') { groups.ocioso += h; continue; }
        if (k.name === '(garbage collector)') groups.coletor_de_lixo += h;
        else if (isApp(k.file)) groups.app += h;
        else if (k.file.indexOf('nm:') === 0) groups.bibliotecas += h;
        else groups.node += h;
        const e = self.get(k.key) || { fn: k.name, file: k.file, line: k.line, hits: 0 };
        e.hits += h; self.set(k.key, e);
    }
    const busy = total - groups.ocioso;
    // tempo INCLUSIVO (a função + tudo que ela chamou) só para código do app
    const incl = new Map();
    const walk = (n, onStack) => {
        let sum = n.hitCount || 0;
        const k = keyOf(n);
        const mine = isApp(k.file) && !onStack.has(k.key);
        if (mine) onStack.add(k.key);
        for (const cid of n.children || []) { const c = byId.get(cid); if (c) sum += walk(c, onStack); }
        if (mine) {
            onStack.delete(k.key);
            const e = incl.get(k.key) || { fn: k.name, file: k.file, line: k.line, hits: 0 };
            e.hits += sum; incl.set(k.key, e);
        }
        return sum;
    };
    if (nodes[0]) walk(nodes[0], new Set());
    const fmt = (e) => ({ fn: e.fn.slice(0, 50), em: e.file + (e.file ? ':' + e.line : ''), ms: Math.round(e.hits * msPer), pct: busy ? Math.round(e.hits / busy * 1000) / 10 : 0 });
    const pctOf = (h) => Math.round(h / total * 1000) / 10;
    return {
        samples: total,
        secs: Math.round(wallMs / 100) / 10,
        ocupado_pct: pctOf(busy),
        grupos: { app: pctOf(groups.app), bibliotecas: pctOf(groups.bibliotecas), node: pctOf(groups.node), coletor_de_lixo: pctOf(groups.coletor_de_lixo), ocioso: pctOf(groups.ocioso) },
        top: [...self.values()].sort((a, b) => b.hits - a.hits).slice(0, 30).map(fmt),
        app: [...incl.values()].sort((a, b) => b.hits - a.hits).slice(0, 25).map(fmt),
    };
}

function capture(secs) {
    return new Promise((resolve, reject) => {
        let inspector;
        try { inspector = require('inspector'); } catch (e) { return reject(e); }
        const session = new inspector.Session();
        try { session.connect(); } catch (e) { return reject(e); }
        const post = (m, p) => new Promise((ok, no) => session.post(m, p || {}, (err, r) => err ? no(err) : ok(r)));
        const end = (err, val) => { try { session.disconnect(); } catch (_) {} err ? reject(err) : resolve(val); };
        post('Profiler.enable')
            .then(() => post('Profiler.setSamplingInterval', { interval: 2000 }))
            .then(() => post('Profiler.start'))
            .then(() => new Promise(r => setTimeout(r, secs * 1000)))
            .then(() => post('Profiler.stop'))
            .then(r => end(null, r.profile))
            .catch(e => end(e));
    });
}

async function run(secs, reason) {
    if (running) return null;
    running = true;
    secs = Math.max(3, Math.min(60, secs | 0 || 10));
    const cpu0 = process.cpuUsage(), t0 = Date.now();
    try {
        const profile = await capture(secs);
        const used = process.cpuUsage(cpu0);
        const out = summarize(profile, secs);
        out.at = new Date(t0).toISOString();
        out.reason = reason;
        out.app_cpu = Math.round((used.user + used.system) / 1000 / Math.max(1, Date.now() - t0) * 100);
        db.probeQuery(
            `INSERT INTO ops_profiles (at, reason, secs, app_cpu, summary) VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [out.at, String(reason).slice(0, 40), secs, out.app_cpu, JSON.stringify(out)]
        ).then(() => db.probeQuery(`DELETE FROM ops_profiles WHERE at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]))
            .catch(err => logger.warn('[ops] gravar foto do processador: ' + err.message));
        return out;
    } catch (err) {
        logger.warn('[ops] foto do processador falhou: ' + err.message);
        return null;
    } finally { running = false; }
}

function start() {
    if (started) return;
    started = true;
    let last = { at: Date.now(), cpu: process.cpuUsage() }, hot = 0, lastClockKey = '';
    setInterval(() => {
        const now = Date.now(), cpu = process.cpuUsage();
        const ms = Math.max(1, now - last.at);
        lastSecCpu = Math.round((cpu.user - last.cpu.user + cpu.system - last.cpu.system) / 1000 / ms * 100);
        last = { at: now, cpu };
        if (running) { hot = 0; return; }
        hot = lastSecCpu >= HOT_PCT ? hot + 1 : 0;
        if (hot >= HOT_SECS && now - lastAuto > COOLDOWN_MS) {
            lastAuto = now; hot = 0;
            run(10, 'pico').catch(() => {});
            return;
        }
        // virada da hora / meia hora: começa 10s antes e pega os 15s seguintes
        const d = new Date(now), m = d.getUTCMinutes(), s = d.getUTCSeconds();
        if ((m === 59 || m === 29) && s >= 50) {
            const key = d.getUTCHours() + ':' + m;
            if (key !== lastClockKey) {
                lastClockKey = key;
                if (lastSecCpu >= CLOCK_MIN_CPU) run(25, 'virada').catch(() => {});
            }
        }
    }, 1000).unref();
}

async function recent(limit) {
    const { rows } = await db.probeQuery(
        `SELECT id, at, reason, secs, app_cpu, summary FROM ops_profiles ORDER BY id DESC LIMIT $1`, [Math.max(1, Math.min(100, limit | 0 || 20))]);
    return rows;
}

module.exports = { start, run, recent, _summarize: summarize };
