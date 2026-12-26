// TESTES DE CRESCIMENTO (dono, 23/12) — dois testes pequenos, cada um com liga/desliga,
// divisão fixa por e-mail e relatório por lado:
//
//  1) ROLETA × PRESENTE (gamification_config 'roulette_gift' { on, pct })
//     O prêmio é o MESMO (1ª chamada de vídeo grátis). Muda só a embalagem:
//       A = roleta de sempre · B = popup de presente (abre → escolhe a modelo → liga).
//
//  2) CONVITE DE QUEM COMPROU (gamification_config 'buyer_invite' { on, pct, group_id })
//     Na tela de "Pagamento confirmado" o comprador ganha um convite pra mandar a um amigo:
//       A = amigo entra direto num GRUPO · B = amigo ganha uma CHAMADA de vídeo grátis.
//     O amigo chega como qualquer lead (sem regra de dias grátis) e recebe a oferta lá dentro.
//
// Passos ficam em growth_events (1 linha por teste+e-mail+passo). Quem comprou depois é lido
// de user_access (venda real), a partir do momento em que a pessoa entrou no teste.
const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');

const TTL = 30 * 1000;
const cache = {};

const bool = v => v === true || v === 'true';
function sanitizeGift(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return { on: bool(c.on), pct: Math.min(100, Math.max(0, parseInt(c.pct, 10) >= 0 ? parseInt(c.pct, 10) : 50)) };
}
function sanitizeInvite(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return {
        on: bool(c.on),
        pct: Math.min(100, Math.max(0, parseInt(c.pct, 10) >= 0 ? parseInt(c.pct, 10) : 50)), // % no lado B (chamada)
        group_id: parseInt(c.group_id, 10) || 0, // grupo do convite quando a compra não foi de grupo
    };
}
const SAN = { roulette_gift: sanitizeGift, buyer_invite: sanitizeInvite, post_offer: c => require('./post-offer').sanitize(c) };

async function config(key) {
    const hit = cache[key];
    if (hit && Date.now() - hit.at < TTL) return hit.cfg;
    let cfg = SAN[key](null);
    try {
        const { rows } = await db.query(`SELECT value FROM gamification_config WHERE key = $1`, [key]);
        cfg = SAN[key](rows[0] && rows[0].value);
    } catch (_) {}
    cache[key] = { at: Date.now(), cfg };
    return cfg;
}
function invalidate() { for (const k of Object.keys(cache)) delete cache[k]; }

// lado fixo por e-mail: o mesmo lead cai sempre no mesmo lado
function arm(key, email, pct) {
    const h = parseInt(crypto.createHash('md5').update(String(email).toLowerCase() + '|' + key).digest('hex').slice(0, 8), 16) % 100;
    return h < pct ? 'B' : 'A';
}

const STEPS = { roulette_gift: ['shown', 'open', 'call'], buyer_invite: ['shown', 'tap'] };
function note(key, email, armv, step) {
    if (!email || !STEPS[key] || !STEPS[key].includes(step) || !/^[AB]$/.test(armv)) return;
    db.query(
        `INSERT INTO growth_events (test, email, arm, step) VALUES ($1, LOWER($2), $3, $4)
         ON CONFLICT (test, email, step) DO NOTHING`, [key, email, armv, step]
    ).catch(e => logger.warn('[testes] evento: ' + e.message));
}

const DAY = `AT TIME ZONE 'America/Sao_Paulo'`;
const SALE = `ua.granted_by = 'webhook' AND ua.status NOT IN ('refunded', 'chargeback')`;

// Roleta × presente: por quem VIU (1ª vez no período)
async function reportGift(from, to) {
    const { rows } = await db.reportQuery(
        `WITH v AS (
             SELECT email, arm, created_at FROM growth_events
              WHERE test = 'roulette_gift' AND step = 'shown'
                AND created_at >= ($1::date::timestamp ${DAY}) AND created_at < (($2::date + 1)::timestamp ${DAY})),
         b AS (
             SELECT v.email,
                    (SELECT COUNT(*) FROM (SELECT DISTINCT ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id) FROM user_access ua
                       WHERE LOWER(ua.email) = v.email AND ${SALE} AND ua.created_at >= v.created_at) x)::int AS sales,
                    (SELECT COALESCE(SUM(amt), 0) FROM (SELECT DISTINCT ON (ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id)) ua.sale_amount AS amt FROM user_access ua
                       WHERE LOWER(ua.email) = v.email AND ${SALE} AND ua.created_at >= v.created_at) y)::float AS gross
               FROM v)
         SELECT v.arm, COUNT(*)::int AS shown,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM growth_events g WHERE g.test = 'roulette_gift' AND g.email = v.email AND g.step = 'open'))::int AS opened,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM growth_events g WHERE g.test = 'roulette_gift' AND g.email = v.email AND g.step = 'call'))::int AS called,
                COUNT(*) FILTER (WHERE b.sales > 0)::int AS buyers,
                COALESCE(SUM(b.sales), 0)::int AS sales, COALESCE(SUM(b.gross), 0)::float AS gross
           FROM v JOIN b ON b.email = v.email GROUP BY 1 ORDER BY 1`, [from, to]);
    return rows.map(r => Object.assign(r, { per_lead: r.shown ? Math.round(r.gross / r.shown * 100) / 100 : 0 }));
}

// Convite de quem comprou: por lado, do comprador (viu/enviou) ao amigo (chegou/cadastrou/comprou)
async function reportInvite(from, to) {
    const { rows } = await db.reportQuery(
        `WITH v AS (
             SELECT email, arm, created_at FROM growth_events
              WHERE test = 'buyer_invite' AND step = 'shown'
                AND created_at >= ($1::date::timestamp ${DAY}) AND created_at < (($2::date + 1)::timestamp ${DAY})),
         f AS (
             SELECT CASE WHEN rv.kind = 'g' THEN 'A' ELSE 'B' END AS arm, rv.visitor_id, LOWER(rv.customer_email) AS email, rv.created_at
               FROM roulette_ref_visits rv
              WHERE rv.kind IN ('g', 'c')
                AND rv.created_at >= ($1::date::timestamp ${DAY}) AND rv.created_at < (($2::date + 1)::timestamp ${DAY})),
         fb AS (
             SELECT f.arm, f.visitor_id,
                    (SELECT COUNT(*) FROM (SELECT DISTINCT ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id) FROM user_access ua
                       WHERE LOWER(ua.email) = f.email AND ${SALE} AND ua.created_at >= f.created_at) x)::int AS sales,
                    (SELECT COALESCE(SUM(amt), 0) FROM (SELECT DISTINCT ON (ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id)) ua.sale_amount AS amt FROM user_access ua
                       WHERE LOWER(ua.email) = f.email AND ${SALE} AND ua.created_at >= f.created_at) y)::float AS gross
               FROM f WHERE f.email IS NOT NULL)
         SELECT a.arm,
                (SELECT COUNT(*) FROM v WHERE v.arm = a.arm)::int AS shown,
                (SELECT COUNT(*) FROM v WHERE v.arm = a.arm AND EXISTS (SELECT 1 FROM growth_events g WHERE g.test = 'buyer_invite' AND g.email = v.email AND g.step = 'tap'))::int AS tapped,
                (SELECT COUNT(*) FROM f WHERE f.arm = a.arm)::int AS friends,
                (SELECT COUNT(*) FROM f WHERE f.arm = a.arm AND f.email IS NOT NULL)::int AS friends_email,
                (SELECT COUNT(*) FROM fb WHERE fb.arm = a.arm AND fb.sales > 0)::int AS friends_buyers,
                (SELECT COALESCE(SUM(fb.gross), 0) FROM fb WHERE fb.arm = a.arm)::float AS gross
           FROM (VALUES ('A'), ('B')) AS a(arm) ORDER BY 1`, [from, to]);
    return rows;
}

module.exports = { config, invalidate, arm, note, sanitizeGift, sanitizeInvite, reportGift, reportInvite, STEPS };
