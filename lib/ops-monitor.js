/**
 * lib/ops-monitor.js — ALARME DE LENTIDÃO (out/2026, após o travamento de 27/10)
 *
 * O próprio servidor se mede a cada minuto e, se o app ficar lento ou o banco
 * engasgar, grava um aviso em ops_alerts — o ARGOS lê e manda a notificação
 * no celular do dono. Avisa de novo quando normaliza.
 *
 * Mede (janela de 1 min):
 *   - tempo das rotas do app (/api/user/*) — média, p90 e só da lista de conversas
 *   - fila do banco (pedidos esperando conexão no pool)
 *   - erros 5xx
 *   - atraso do event loop (servidor "engasgado" em CPU)
 * Regra: 2 minutos RUINS seguidos → alerta (evita falso alarme de 1 pico);
 * 3 minutos BONS seguidos → "normalizado". No máx. 1 alerta a cada 30 min.
 * RAIO-X (nov/2026): cada minuto vira 1 linha em ops_minutes (rotas, painel, notificações
 * saindo, carga da máquina). Quando a fila do banco enche, pergunta ao banco o que ele está
 * rodando naquele instante (pg_stat_activity). O Argos lê e mostra a causa de cada alarme.
 * Consumo: app_cpu = CPU do próprio app (100 = 1 núcleo inteiro; perto disso o app engasga
 * sozinho); host_cpu = % da máquina inteira (alto com app_cpu baixo = o peso veio de fora);
 * pool_total/pool_idle = conexões do banco abertas/livres no pior momento da fila.
 * Custo: só contadores em memória + 1 gravação por minuto.
 */
const os = require('os');
const fs = require('fs');
const db = require('../db');
const { logger } = require('./logger');

const LIMITS = {
    p90Ms: 2500,        // 90% dos pedidos do app abaixo de 2,5s
    chatsAvgMs: 3000,   // lista de conversas: média abaixo de 3s
    poolWaiting: 12,    // até 12 pedidos na fila do banco...
    poolSlowMs: 800,    // ...mas só conta se a resposta TAMBÉM passou disso (fila de meio segundo com app rápido não é problema)
    poolHuge: 80,       // fila gigante conta sempre
    errors5xx: 30,      // até 30 erros de servidor/min
    loopLagMs: 1500,    // event loop travado por mais de 1,5s
    minReqs: 20,        // só julga tempo com volume mínimo na janela
};
const PROBE_AT_WAITING = 5;   // a partir de 5 na fila, pergunta ao banco o que está rodando
const PROBE_GAP_MS = 15000;   // no máx. 1 pergunta a cada 15s
const KEEP_DAYS = 14;

let win = newWindow();
let history = [];           // últimos 60 minutos (pro painel)
let badStreak = 0, goodStreak = 0, alerting = false, alertStart = null, lastAlertAt = 0;
let started = false;

function newWindow() {
    return { durs: [], chats: [], errors: 0, poolMax: 0, lagMax: 0, lagAt: null, acquires: 0, reqs: 0, routes: {}, admin: {}, pushes: 0, db: null, poolTotal: 0, poolIdle: 0 };
}

// Consumo de CPU desde a última leitura (1x por minuto)
let lastCpu = { at: Date.now(), proc: process.cpuUsage(), host: hostTimes() };
function hostTimes() {
    let idle = 0, total = 0;
    for (const c of os.cpus()) {
        for (const k of Object.keys(c.times)) total += c.times[k];
        idle += c.times.idle;
    }
    return { idle, total };
}
function readCpu() {
    const now = Date.now(), proc = process.cpuUsage(), host = hostTimes();
    const ms = Math.max(1, now - lastCpu.at);
    const appMs = (proc.user - lastCpu.proc.user + proc.system - lastCpu.proc.system) / 1000;
    const dTotal = host.total - lastCpu.host.total;
    const dIdle = host.idle - lastCpu.host.idle;
    lastCpu = { at: now, proc, host };
    return { app_cpu: Math.round(appMs / ms * 100), host_cpu: dTotal > 0 ? Math.round((1 - dIdle / dTotal) * 100) : 0 };
}

// ── MEDIÇÃO EXTRA (dez/2026): de onde vem o congelamento da virada da hora? ──
// Só Linux (/proc). iowait = máquina esperando disco; steal = processador tomado por outra
// máquina virtual do mesmo servidor físico; threads = CPU do app por linha de execução
// (100 = 1 núcleo): main = atende os pedidos, libuv = compactação/arquivos/DNS, v8 = coletor
// de lixo e afins; net = MB que o app enviou/recebeu (respostas + banco); mem em MB.
function parseProcStat(txt) {
    const f = String(txt).split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    if (f.length < 8) return null;
    return { total: f.slice(0, 8).reduce((a, b) => a + b, 0), iowait: f[4], steal: f[7] };
}
function parseTaskStat(txt) {
    const t = String(txt), a = t.indexOf('('), b = t.lastIndexOf(')');
    if (a < 0 || b < 0) return null;
    const f = t.slice(b + 2).split(' ');
    return { comm: t.slice(a + 1, b), ticks: (Number(f[11]) || 0) + (Number(f[12]) || 0) };
}
function parseNetDev(txt) {
    let rx = 0, tx = 0;
    for (const line of String(txt).split('\n')) {
        const m = line.match(/^\s*([^:\s]+):\s*(.+)$/);
        if (!m || m[1] === 'lo') continue;
        const f = m[2].trim().split(/\s+/).map(Number);
        rx += f[0] || 0; tx += f[8] || 0;
    }
    return { rx, tx };
}
function threadKind(comm, isMain) {
    if (isMain) return 'main';
    if (/^libuv/.test(comm)) return 'libuv';
    if (/V8|DelayedTask|Signal/i.test(comm)) return 'v8';
    return 'outros';
}
function readExtraRaw() {
    const out = { at: Date.now(), stat: null, threads: null, net: null };
    try { out.stat = parseProcStat(fs.readFileSync('/proc/stat', 'utf8')); } catch (_) {}
    try {
        const th = {};
        for (const tid of fs.readdirSync('/proc/self/task')) {
            try {
                const p = parseTaskStat(fs.readFileSync('/proc/self/task/' + tid + '/stat', 'utf8'));
                if (!p) continue;
                const k = threadKind(p.comm, Number(tid) === process.pid);
                th[k] = (th[k] || 0) + p.ticks;
            } catch (_) {}
        }
        out.threads = th;
    } catch (_) {}
    try { out.net = parseNetDev(fs.readFileSync('/proc/self/net/dev', 'utf8')); } catch (_) {}
    return out;
}
function diffExtra(a, b) {
    const x = {}, secs = Math.max(1, (b.at - a.at) / 1000);
    if (a.stat && b.stat && b.stat.total > a.stat.total) {
        const d = b.stat.total - a.stat.total;
        x.iowait = Math.round((b.stat.iowait - a.stat.iowait) / d * 1000) / 10;
        x.steal = Math.round((b.stat.steal - a.stat.steal) / d * 1000) / 10;
    }
    if (a.threads && b.threads) {
        x.threads = {};   // tick = 1/100 s → ticks/seg = % de 1 núcleo
        for (const k of Object.keys(b.threads)) x.threads[k] = Math.max(0, Math.round((b.threads[k] - (a.threads[k] || 0)) / secs));
    }
    if (a.net && b.net) {
        x.tx_mb = Math.max(0, Math.round((b.net.tx - a.net.tx) / 104857.6) / 10);
        x.rx_mb = Math.max(0, Math.round((b.net.rx - a.net.rx) / 104857.6) / 10);
    }
    return x;
}
let lastExtra = readExtraRaw();
function readExtra(w) {
    const now = readExtraRaw();
    const x = diffExtra(lastExtra, now);
    lastExtra = now;
    const m = process.memoryUsage();
    x.heap_mb = Math.round(m.heapUsed / 1048576); x.rss_mb = Math.round(m.rss / 1048576);
    x.db_acq = w.acquires;            // quantas vezes o app pegou uma conexão do banco no minuto
    if (w.lagAt) x.lag_at = w.lagAt;  // segundo exato do maior engasgo (hh:mm:ss de Brasília)
    return x;
}

// chamado pelo middleware de log do server.js
function record(path, status, ms) {
    if (!path || path.indexOf('/api/') !== 0) return;
    // Painel não entra no tempo do app, mas fica anotado: relatório pesado também enche o banco
    if (path.indexOf('/api/admin') === 0) {
        const k = path.replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 80);
        const a = win.admin[k] || (Object.keys(win.admin).length < 100 ? (win.admin[k] = { n: 0, ms: 0, max: 0 }) : null);
        if (a) { a.n++; a.ms += ms; if (ms > a.max) a.max = ms; }
        return;
    }
    if (path.indexOf('/api/user/push/ack') === 0) return;
    win.reqs++;
    if (win.durs.length < 5000) win.durs.push(ms);
    if (path === '/api/user/chats' && win.chats.length < 2000) win.chats.push(ms);
    if (status >= 500) win.errors++;
    // RAIO-X: soma por rota (números viram :id) pra saber QUAL tela pesou
    const key = path.split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 80);
    const r = win.routes[key] || (Object.keys(win.routes).length < 300 ? (win.routes[key] = { n: 0, ms: 0, max: 0 }) : null);
    if (r) { r.n++; r.ms += ms; if (ms > r.max) r.max = ms; }
}

// quantas notificações saíram (a rotina avisa aqui): liga pico de acesso com envio em massa
function notePushes(n) { win.pushes += n; }

// O que o banco está rodando AGORA. Roda fora da fila principal; se falhar, só fica sem o dado.
let probing = false, lastProbe = 0;
async function probeDb(waiting) {
    if (probing || Date.now() - lastProbe < PROBE_GAP_MS) return;
    probing = true; lastProbe = Date.now();
    const target = win; // o minuto em que a fila encheu, mesmo que a resposta chegue depois
    try {
        const { rows } = await db.probeQuery(`
            SELECT application_name AS app, state, wait_event_type AS wait,
                   ROUND(EXTRACT(EPOCH FROM NOW() - query_start) * 1000)::int AS ms,
                   LEFT(REGEXP_REPLACE(query, '\\s+', ' ', 'g'), 200) AS sql
              FROM pg_stat_activity
             WHERE pid <> pg_backend_pid() AND state IS NOT NULL AND state <> 'idle'
             ORDER BY query_start LIMIT 40`);
        if (!target.db || waiting > target.db.waiting) {
            target.db = { at: new Date().toISOString(), waiting, active: rows.length, longest: rows.slice(0, 8) };
        }
    } catch (err) { logger.warn('[ops] raio-x do banco: ' + err.message); }
    finally { probing = false; }
}

function topRoutes(w, limit) {
    return Object.keys(w.routes).map(k => {
        const r = w.routes[k];
        return { rota: k, pedidos: r.n, media_ms: Math.round(r.ms / r.n), max_ms: r.max, total_s: Math.round(r.ms / 1000) };
    }).sort((a, b) => b.total_s - a.total_s || b.pedidos - a.pedidos).slice(0, limit);
}

function pct(arr, p) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}
const avg = (arr) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;

function snapshot(w) {
    return {
        at: new Date().toISOString(),
        reqs: w.reqs,
        p90: pct(w.durs, 0.9),
        avg: avg(w.durs),
        chats_avg: avg(w.chats),
        chats_n: w.chats.length,
        errors: w.errors,
        pool_waiting: w.poolMax,
        pool_total: w.poolTotal,
        pool_idle: w.poolIdle,
        loop_lag: w.lagMax,
        top: topRoutes(w, 8),
        admin: Object.keys(w.admin).map(k => ({ rota: k, pedidos: w.admin[k].n, media_ms: Math.round(w.admin[k].ms / w.admin[k].n), max_ms: w.admin[k].max }))
            .sort((a, b) => b.media_ms * b.pedidos - a.media_ms * a.pedidos).slice(0, 5),
        pushes: w.pushes,
        load1: Math.round(os.loadavg()[0] * 10) / 10,
        cpus: os.cpus().length,
        db: w.db,
    };
}

let lastPurge = 0;
async function saveMinute(s) {
    // conexão própria: com a fila lotada, a fila principal perderia justamente os minutos ruins
    await db.probeQuery(
        `INSERT INTO ops_minutes (at, reqs, p90, chats_avg, errors, pool_waiting, loop_lag, load1, pushes, top, admin, db_running, app_cpu, host_cpu, pool_total, pool_idle, extra)
         VALUES (DATE_TRUNC('minute', NOW()), $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb)
         ON CONFLICT (at) DO NOTHING`,
        [s.reqs, s.p90, s.chats_avg, s.errors, s.pool_waiting, s.loop_lag, s.load1, s.pushes,
            JSON.stringify(s.top.slice(0, 5)), JSON.stringify(s.admin), s.db ? JSON.stringify(s.db) : null,
            s.app_cpu, s.host_cpu, s.pool_total, s.pool_idle, JSON.stringify(s.extra || {})]);
    if (Date.now() - lastPurge > 3600000) {
        lastPurge = Date.now();
        await db.probeQuery(`DELETE FROM ops_minutes WHERE at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]);
    }
}

function problems(s) {
    const out = [];
    if (s.reqs >= LIMITS.minReqs && s.p90 > LIMITS.p90Ms) out.push(`app respondendo em ${(s.p90 / 1000).toFixed(1)}s (normal: menos de 1s)`);
    if (s.chats_n >= 5 && s.chats_avg > LIMITS.chatsAvgMs) out.push(`conversas levando ${(s.chats_avg / 1000).toFixed(1)}s pra abrir`);
    if (s.pool_waiting > LIMITS.poolHuge || (s.pool_waiting > LIMITS.poolWaiting && s.p90 > LIMITS.poolSlowMs)) out.push(`banco com ${s.pool_waiting} pedidos na fila`);
    if (s.errors > LIMITS.errors5xx) out.push(`${s.errors} erros de servidor no último minuto`);
    if (s.loop_lag > LIMITS.loopLagMs) out.push(`servidor engasgado (${(s.loop_lag / 1000).toFixed(1)}s de atraso)`);
    return out;
}

// O AVISO CHEGA PELO ARGOS (decisão do dono): aqui só grava na tabela
// ops_alerts; o Argos lê (conexão só leitura) a cada minuto e manda a
// notificação no celular dele. Sem e-mail/login específico no app.
async function notify(kind, title, body, snap) {
    try {
        await db.probeQuery(
            `INSERT INTO ops_alerts (kind, title, body, stats) VALUES ($1, $2, $3, $4::jsonb)`,
            [kind, title.slice(0, 120), body.slice(0, 500), JSON.stringify(snap || {})]);
        return 1;
    } catch (err) { logger.warn('[ops] gravar alerta: ' + err.message); return 0; }
}

async function evaluate() {
    const w = win; win = newWindow();
    const s = Object.assign(snapshot(w), readCpu());
    try { s.extra = readExtra(w); } catch (_) { s.extra = {}; }
    history.push(s); if (history.length > 60) history.shift();
    saveMinute(s).catch(err => logger.warn('[ops] gravar minuto: ' + err.message));
    const probs = problems(s);
    if (probs.length) { badStreak++; goodStreak = 0; } else { goodStreak++; badStreak = 0; }

    if (!alerting && badStreak >= 2 && Date.now() - lastAlertAt > 30 * 60000) {
        alerting = true; alertStart = Date.now(); lastAlertAt = Date.now();
        logger.error('[ops] ALERTA: ' + probs.join(' · '));
        // raio-x vai junto: rotas mais pesadas + os últimos 10 minutos
        await notify('slow', '⚠️ App lento agora', probs.join(' · '), { ...s, ultimos_min: history.slice(-10) });
    } else if (alerting && goodStreak >= 3) {
        alerting = false;
        const mins = Math.max(1, Math.round((Date.now() - alertStart) / 60000));
        logger.info(`[ops] normalizado após ${mins} min`);
        await notify('ok', '✅ App normalizado', `Tudo respondendo rápido de novo (lento por ${mins} min).`, s);
    }
}

function start() {
    if (started) return;
    started = true;
    // fila do banco: amostra a cada 5s (guarda o pior do minuto)
    setInterval(() => {
        try {
            const p = db.pool;
            if (p && typeof p.waitingCount === 'number' && p.waitingCount > win.poolMax) {
                win.poolMax = p.waitingCount;
                win.poolTotal = p.totalCount;
                win.poolIdle = p.idleCount;
            }
            if (p && p.waitingCount >= PROBE_AT_WAITING) probeDb(p.waitingCount);
        } catch (_) {}
    }, 5000).unref();
    try { if (db.pool && db.pool.on) db.pool.on('acquire', () => { win.acquires++; }); } catch (_) {}
    // atraso do event loop: timer de 500ms que deveria disparar no tempo
    let last = Date.now();
    setInterval(() => {
        const now = Date.now();
        const lag = Math.max(0, now - last - 500);
        if (lag > win.lagMax) {
            win.lagMax = lag;
            if (lag >= 200) win.lagAt = new Date(now - 3 * 3600000).toISOString().slice(11, 19);
        }
        last = now;
    }, 500).unref();
    setInterval(() => { evaluate().catch(err => logger.warn('[ops] avaliar: ' + err.message)); }, 60000).unref();
    logger.info('[ops] alarme de lentidão ligado (avalia a cada 1 min)');
}

function status() {
    return { alerting, limits: LIMITS, current: snapshot(win), history };
}

module.exports = { start, record, notePushes, status, notify, _evaluate: evaluate, _problems: problems, _x: { parseProcStat, parseTaskStat, parseNetDev, threadKind, diffExtra } };
