// TESTE A/B DE CONVERSA NO FUNIL (dono, 23/12)
// Metade dos leads do funil vê a conversa de sempre (A); a outra metade vê uma
// CÓPIA dela (B) no mesmo lugar da lista — e a cópia manda a 1ª mensagem
// sozinha, segundos depois de ele chegar. Config por funil em funnels.ab_test:
//   { on, from (conversa atual), to (cópia), pct (% dos leads no B), delay (s) }
// O lado é fixo por aparelho (md5 do visitante). Só entra no teste o lead NOVO
// (sem conversa com nenhuma das duas) — quem já conversava fica como estava.
const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');

const TTL = 30 * 1000;
let cache = { at: 0, bySlug: new Map(), list: [] };
const seen = new Set(); // funil|visitante já gravado (evita 1 gravação por pedido)

function sanitizeOne(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const from = parseInt(c.from, 10) || 0, to = parseInt(c.to, 10) || 0;
    return {
        on: (c.on === true || c.on === 'true') && from > 0 && to > 0 && from !== to,
        from, to,
        pct: Math.min(100, Math.max(1, parseInt(c.pct, 10) || 50)),
        delay: Math.min(600, Math.max(0, parseInt(c.delay, 10) >= 0 ? parseInt(c.delay, 10) : 3)),
    };
}
// `more` = outros testes do MESMO funil (outra conversa × a cópia dela), até 3. Cada um sorteia e conta separado.
function sanitize(raw) {
    const out = sanitizeOne(raw);
    const more = (raw && Array.isArray(raw.more) ? raw.more : []).slice(0, 3).map(sanitizeOne).filter(x => x.from > 0 && x.to > 0 && x.from !== x.to);
    if (more.length) out.more = more;
    return out;
}
// chave do teste na tabela de visitas: o principal usa o id do funil; os extras, um número negativo próprio
const moreKey = (funnelId, i) => -(funnelId * 100 + i + 1);

async function load() {
    if (Date.now() - cache.at < TTL) return cache;
    try {
        const { rows } = await db.query(
            `SELECT id, slug, ab_test FROM funnels WHERE active = true AND ab_test IS NOT NULL`);
        const bySlug = new Map(), list = [];
        for (const r of rows) {
            const t = sanitize(r.ab_test);
            const tests = [];
            if (t.on) { t.funnel_id = r.id; t.vkey = r.id; t.slug = r.slug; tests.push(t); }
            (t.more || []).forEach((m, i) => { if (m.on) { m.funnel_id = r.id; m.vkey = moreKey(r.id, i); m.slug = r.slug; tests.push(m); } });
            if (!tests.length) continue;
            bySlug.set(String(r.slug).toLowerCase(), tests); list.push(...tests);
        }
        cache = { at: Date.now(), bySlug, list };
    } catch (e) {
        // coluna ainda não existe (deploy antigo) ou banco ocupado: sem teste
        cache = { at: Date.now(), bySlug: new Map(), list: [] };
    }
    return cache;
}
function invalidate() { cache.at = 0; }

function armFor(test, visitor) {
    const h = parseInt(crypto.createHash('md5').update(String(visitor) + '|fab|' + (test.vkey || test.funnel_id)).digest('hex').slice(0, 8), 16) % 100;
    return h < test.pct ? 'B' : 'A';
}

function noteVisit(test, visitor, arm) {
    const k = (test.vkey || test.funnel_id) + '|' + visitor;
    if (seen.has(k)) return;
    if (seen.size > 200000) seen.clear();
    seen.add(k);
    db.query(
        `INSERT INTO funnel_ab_visits (funnel_id, visitor_id, arm, chat_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (funnel_id, visitor_id) DO NOTHING`,
        [test.vkey || test.funnel_id, String(visitor).slice(0, 80), arm, arm === 'B' ? test.to : test.from]
    ).catch(e => { seen.delete(k); logger.warn('[funnel-ab] visita: ' + e.message); });
}

// Relatório por lado. Tudo por VISITANTE que entrou no teste no período (dia de Brasília).
async function report(funnelId, from, to) {
    const { rows } = await db.reportQuery(
        `WITH v AS (
             SELECT visitor_id, arm, chat_id, created_at FROM funnel_ab_visits
              WHERE funnel_id = $1
                AND created_at >= ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
                AND created_at <  (($3::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')),
         s AS (
             SELECT v.visitor_id, v.arm, v.created_at,
                    BOOL_OR(cs.chat_id = v.chat_id) AS opened,
                    BOOL_OR(cs.chat_id = v.chat_id AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = cs.id AND m.sender = 'user')) AS talked,
                    BOOL_OR(EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = cs.id AND m.sender = 'user')) AS talked_any,
                    MAX(LOWER(cs.customer_email)) FILTER (WHERE cs.customer_email IS NOT NULL AND cs.customer_email NOT LIKE '%@preview.local') AS email
               FROM v LEFT JOIN chat_sessions cs ON cs.visitor_id = v.visitor_id
              GROUP BY 1, 2, 3),
         b AS (
             SELECT s.visitor_id,
                    (SELECT COUNT(*) FROM (SELECT DISTINCT ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id) FROM user_access ua
                       WHERE LOWER(ua.email) = s.email AND ua.granted_by = 'webhook' AND ua.status NOT IN ('refunded', 'chargeback')
                         AND ua.created_at >= s.created_at) x)::int AS sales,
                    (SELECT COALESCE(SUM(amt), 0) FROM (SELECT DISTINCT ON (ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id)) ua.sale_amount AS amt FROM user_access ua
                       WHERE LOWER(ua.email) = s.email AND ua.granted_by = 'webhook' AND ua.status NOT IN ('refunded', 'chargeback')
                         AND ua.created_at >= s.created_at) y)::float AS gross
               FROM s WHERE s.email IS NOT NULL)
         SELECT s.arm,
                COUNT(*)::int AS visitors,
                COUNT(*) FILTER (WHERE s.opened)::int AS opened,
                COUNT(*) FILTER (WHERE s.talked)::int AS talked,
                COUNT(*) FILTER (WHERE s.talked_any)::int AS talked_any,
                COUNT(*) FILTER (WHERE s.email IS NOT NULL)::int AS emails,
                COUNT(*) FILTER (WHERE b.sales > 0)::int AS buyers,
                COALESCE(SUM(b.sales), 0)::int AS sales,
                COALESCE(SUM(b.gross), 0)::float AS gross
           FROM s LEFT JOIN b ON b.visitor_id = s.visitor_id
          GROUP BY 1 ORDER BY 1`, [funnelId, from, to]);
    return rows.map(r => Object.assign(r, {
        per_visitor: r.visitors ? Math.round(r.gross / r.visitors * 100) / 100 : 0,
    }));
}

module.exports = { sanitize, moreKey, load, invalidate, armFor, noteVisit, report };
