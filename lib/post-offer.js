/**
 * OFERTA PÓS-COMPRA (26/12) — popup de 1 toque logo depois do "Pagamento confirmado" do Pix do app.
 * Config: gamification_config 'post_offer' { on, pct, mins, pass_floor, low_offer, low_price, high_min, high_price }.
 * Regras (do dono):
 *   comprou GRUPO  → o valor pago vira desconto no Passe (arredonda pra cima de 5 em 5), nunca abaixo de pass_floor
 *   outra compra ≥ high_min → Passe por high_price
 *   outra compra menor → oferta `low_offer` (id de product_offers) por low_price
 *   já tem o produto → tenta a outra; não sobrou nada → não mostra.
 * TESTE DA OFERTA DE QUEM COMPROU GRUPO (28/12): `grp_pct`% deles (fixo por e-mail) vê OUTRO GRUPO por low_price
 *   (1º de `grp_offers` que ele ainda não tem; vazio = low_offer) no lugar do Passe. growth_events.variant = 'passe' | 'grupo' | 'outra'
 *   (gravado também no lado A, que não vê nada: é a comparação de cada variação).
 * TESTE: lado B vê, lado A não (fixo por e-mail). 1 vez por e-mail na vida (growth_events 'shown').
 * O preço é SEMPRE refeito no servidor a partir do Pix pago (o app só manda o id do Pix).
 */
const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');
const growth = require('./growth-tests');

const DEF = { on: false, pct: 50, mins: 5, pass_floor: 37.9, low_offer: 0, low_price: 9.9, high_min: 50, high_price: 39.9, grp_pct: 0, grp_offers: [] };
const num = (v, d) => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return n > 0 ? Math.round(n * 100) / 100 : d; };
function sanitize(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return {
        on: c.on === true || c.on === 'true',
        pct: Math.min(100, Math.max(0, parseInt(c.pct, 10) >= 0 ? parseInt(c.pct, 10) : DEF.pct)),
        mins: Math.min(30, Math.max(1, parseInt(c.mins, 10) || DEF.mins)),
        pass_floor: num(c.pass_floor, DEF.pass_floor),
        low_offer: parseInt(c.low_offer, 10) || 0,
        low_price: num(c.low_price, DEF.low_price),
        high_min: num(c.high_min, DEF.high_min),
        high_price: num(c.high_price, DEF.high_price),
        grp_pct: Math.min(100, Math.max(0, parseInt(c.grp_pct, 10) || 0)),
        grp_offers: [...new Set((Array.isArray(c.grp_offers) ? c.grp_offers : String(c.grp_offers || '').split(/[\s,;]+/))
            .map(x => parseInt(x, 10)).filter(x => x > 0))].slice(0, 4),
    };
}

async function offerRow(where, arg) {
    const { rows: [o] } = await db.query(
        `SELECT po.id, po.offer_id, po.product_id, COALESCE(po.price, p.price)::float AS price, p.price::float AS product_price,
                p.name, COALESCE(p.is_group_pass, false) AS is_pass
           FROM product_offers po JOIN products p ON p.id = po.product_id
          WHERE po.gateway = 'kirvano' AND COALESCE(po.is_active, true) = true AND p.is_active = true AND ${where}
          ORDER BY (po.offer_id ~ '^[0-9a-f-]{36}$') DESC, (COALESCE(po.price, p.price) = p.price) DESC, po.id LIMIT 1`, [arg]);
    return o || null;
}
const owns = async (email, pid) => (await db.query(
    `SELECT 1 FROM user_access WHERE LOWER(email) = $1 AND product_id = $2 AND status = 'active'
        AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`, [email, pid])).rows.length > 0;

// A compra paga (Pix do app) → { email, cat, amount }
async function paidPurchase(pi) {
    if (!/^pi_[A-Za-z0-9]+$/.test(String(pi || ''))) return null;
    const { rows: [e] } = await db.query(
        `SELECT LOWER(c.email) AS email, c.cat, c.amount::float AS amount, c.vid FROM checkout_events c
          WHERE c.pi = $1 AND c.step = 'pix' AND c.email IS NOT NULL
            AND EXISTS (SELECT 1 FROM processed_sales ps WHERE ps.gateway = 'stripe' AND ps.sale_id = $1 AND ps.done = true)
          LIMIT 1`, [pi]);
    return e || null;
}

// Decide a oferta dessa compra (sem gravar nada). null = nada a oferecer.
async function decide(cfg, buy) {
    const pass = await offerRow('p.is_group_pass = $1', true).catch(() => null);
    const low = cfg.low_offer ? await offerRow('po.id = $1', cfg.low_offer).catch(() => null) : null;
    const passFull = pass ? (pass.product_price || pass.price) : 0;
    const cands = [];
    const addPass = (price, credit) => { if (pass && passFull > price + 1) cands.push({ kind: 'pass', o: pass, old: passFull, price, credit: credit || 0 }); };
    const addLowRow = o => { if (o) { const old = o.product_price > cfg.low_price + 1 ? o.product_price : (o.price > cfg.low_price + 1 ? o.price : 0); if (old) cands.push({ kind: 'low', o, old, price: cfg.low_price }); } };
    const addLow = () => addLowRow(low);
    let variant = 'outra';
    if (buy.cat === 'grupos') {
        const credit = Math.ceil((buy.amount - 0.5) / 5) * 5; // 19,90 → 20 · 34,80 → 35 · 39,80 → 40
        const price = Math.max(cfg.pass_floor, Math.round((passFull - credit) * 100) / 100);
        // lado "outro grupo" do teste: fixo por e-mail (sorteio próprio, separado do viu/não viu)
        const h = parseInt(crypto.createHash('md5').update(buy.email + '|post_offer_grp').digest('hex').slice(0, 8), 16) % 100;
        if (h < cfg.grp_pct) {
            variant = 'grupo';
            for (const id of (cfg.grp_offers.length ? cfg.grp_offers : [cfg.low_offer]).filter(Boolean)) addLowRow(await offerRow('po.id = $1', id).catch(() => null));
            addPass(price, Math.round(passFull - price));
        } else { variant = 'passe'; addPass(price, Math.round(passFull - price)); addLow(); }
    } else if (buy.amount >= cfg.high_min) { addPass(cfg.high_price); addLow(); }
    else { addLow(); addPass(cfg.high_price); }
    for (const c of cands) if (!(await owns(buy.email, c.o.product_id))) return Object.assign(c, { variant });
    return null;
}

// App pergunta logo depois do "pago": mostra? (grava 'shown' 1x por e-mail; lado A = controle, não vê)
async function forPopup(pi, ctx) {
    const cfg = sanitize(await growth.config('post_offer'));
    if (!cfg.on) return null;
    const buy = await paidPurchase(pi);
    if (!buy) return null;
    const c = await decide(cfg, buy);
    if (!c) return null;
    const arm = growth.arm('post_offer', buy.email, cfg.pct);
    const ins = await db.query(
        `INSERT INTO growth_events (test, email, arm, step, ref, variant) VALUES ('post_offer', $1, $2, 'shown', $3, $4)
         ON CONFLICT (test, email, step) DO NOTHING RETURNING 1`, [buy.email, arm, pi, c.variant]);
    if (!ins.rows.length || arm !== 'B') return null;
    const ck = require('./app-checkout');
    const r = await ck.resolve({ url: 'https://pay.kirvano.com/' + c.o.offer_id, ref: 'pos', vid: buy.vid || ctx.vid, email: buy.email, city: ctx.city });
    if (!r || r.plans) return null;
    let count = '';
    if (c.kind === 'pass') {
        const { rows: [g] } = await db.query(`SELECT COUNT(*)::int AS n FROM groups WHERE active = true AND is_free = false AND product_id IS NOT NULL`).catch(() => ({ rows: [{}] }));
        if (g && g.n > 1) count = g.n + ' grupos';
    }
    return {
        secs: cfg.mins * 60, kind: c.kind, product_id: c.o.product_id,
        name: c.kind === 'pass' ? 'TODOS OS GRUPOS' : String(r.title || c.o.name).toUpperCase().slice(0, 40),
        old: c.old, price: c.price,
        off: c.kind === 'pass' ? 'R$' + Math.round(c.old - c.price) : Math.round((1 - c.price / c.old) * 100) + '%',
        count, photos: (r.photos || []).slice(0, 3),
        btn: c.kind === 'pass' ? 'LIBERAR TUDO' : 'QUERO ENTRAR',
        enter: c.kind === 'pass' ? '/?go=groups' : (r.enter || '/?go=compras'),
    };
}

// Gerar o Pix da oferta: refaz a conta no servidor e confere o prazo (relógio + folga de 3 min)
async function forPix(pi, email) {
    const cfg = sanitize(await growth.config('post_offer'));
    if (!cfg.on) return null;
    const buy = await paidPurchase(pi);
    if (!buy || buy.email !== String(email || '').toLowerCase()) return null;
    const { rows: [s] } = await db.query(
        `SELECT arm, created_at FROM growth_events WHERE test = 'post_offer' AND email = $1 AND step = 'shown' AND ref = $2`, [buy.email, pi]);
    if (!s || s.arm !== 'B' || Date.now() - new Date(s.created_at).getTime() > (cfg.mins + 3) * 60000) return null;
    const c = await decide(cfg, buy);
    if (!c) return null;
    return { url: 'https://pay.kirvano.com/' + c.o.offer_id, price: c.price, kind: c.kind };
}

function note(email, step, ref, val) {
    if (!email || !['tap', 'pix'].includes(step)) return;
    db.query(
        `INSERT INTO growth_events (test, email, arm, step, ref, val) VALUES ('post_offer', LOWER($1), 'B', $2, $3, $4)
         ON CONFLICT (test, email, step) DO UPDATE SET ref = EXCLUDED.ref, val = EXCLUDED.val`, [email, step, ref || null, val || null]
    ).catch(e => logger.warn('[pós-compra] evento: ' + e.message));
}

// Relatório por lado: quem chegou no "pago" com oferta possível; lado B viu. Critério = R$ por pessoa DEPOIS desse momento.
async function report(from, to) {
    const DAY = `AT TIME ZONE 'America/Sao_Paulo'`;
    const SALE = `ua.granted_by = 'webhook' AND ua.status NOT IN ('refunded', 'chargeback')`;
    const { rows } = await db.reportQuery(
        `WITH v AS (
             SELECT email, arm, ref, created_at, COALESCE(variant, '') AS variant FROM growth_events
              WHERE test = 'post_offer' AND step = 'shown'
                AND created_at >= ($1::date::timestamp ${DAY}) AND created_at < (($2::date + 1)::timestamp ${DAY})),
         b AS (
             SELECT v.email,
                    (SELECT COALESCE(SUM(amt), 0) FROM (SELECT DISTINCT ON (ua.gateway, COALESCE(ua.sale_id, 'ua_' || ua.id)) ua.sale_amount AS amt FROM user_access ua
                       WHERE LOWER(ua.email) = v.email AND ${SALE} AND ua.created_at > v.created_at
                         AND COALESCE(ua.sale_id, '') <> COALESCE(v.ref, '-')) y)::float AS gross,
                    (SELECT p.val FROM growth_events p WHERE p.test = 'post_offer' AND p.email = v.email AND p.step = 'pix'
                        AND EXISTS (SELECT 1 FROM processed_sales ps WHERE ps.gateway = 'stripe' AND ps.sale_id = p.ref AND ps.done = true))::float AS offer_paid
               FROM v)
         SELECT v.variant, v.arm, COUNT(*)::int AS people,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM growth_events g WHERE g.test = 'post_offer' AND g.email = v.email AND g.step = 'tap'))::int AS tapped,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM growth_events g WHERE g.test = 'post_offer' AND g.email = v.email AND g.step = 'pix'))::int AS pix,
                COUNT(*) FILTER (WHERE b.offer_paid > 0)::int AS paid,
                COALESCE(SUM(b.offer_paid), 0)::float AS offer_gross,
                COALESCE(SUM(b.gross), 0)::float AS gross
           FROM v JOIN b ON b.email = v.email GROUP BY 1, 2 ORDER BY 1, 2`, [from, to]);
    return rows.map(r => Object.assign(r, { per_person: r.people ? Math.round(r.gross / r.people * 100) / 100 : 0 }));
}

module.exports = { sanitize, forPopup, forPix, note, report };
