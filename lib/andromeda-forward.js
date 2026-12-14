/**
 * lib/andromeda-forward.js — repassa os acontecimentos da STRIPE pra Andrômeda
 * (sistema de análise do dono) no MESMO formato do webhook da Kirvano, assim a
 * Andrômeda não precisa mudar nada: POST <andromeda>/webhook/kirvano.
 *
 *   Pix gerado → event PIX_GENERATED   (conta na conversão; não é venda)
 *   Aprovada   → event SALE_APPROVED   (commission = LÍQUIDO real da Stripe)
 *   Reembolso / contestação → SALE_REFUNDED / SALE_CHARGEBACK
 *
 * Líquido: lê o balance_transaction do pagamento (chave App Pix com leitura de
 * Charges + Balance). Se a Stripe não responder, estima pela taxa do painel.
 * Nunca derruba a venda: tudo em 2º plano, com try/catch.
 * Config (system_settings.andromeda_forward): { url, enabled, pix_pct, card_pct, card_fixed }
 */
const db = require('../db');
const { logger } = require('./logger');

const DEFAULTS = {
    url: 'https://iago-andromeda.jq3pgw.easypanel.host/webhook/kirvano',
    enabled: true,
    pix_pct: 1.19,      // estimativa (só usada se a Stripe não devolver o líquido)
    card_pct: 3.99,
    card_fixed: 0.39,
};
let cfgCache = { at: 0, val: null };
async function cfg() {
    if (cfgCache.val && Date.now() - cfgCache.at < 60000) return cfgCache.val;
    let v = {};
    try {
        const { rows: [r] } = await db.query(`SELECT value FROM system_settings WHERE key = 'andromeda_forward'`);
        if (r && r.value && typeof r.value === 'object') v = r.value;
    } catch (_) {}
    cfgCache = { at: Date.now(), val: Object.assign({}, DEFAULTS, v) };
    return cfgCache.val;
}

async function post(body) {
    const c = await cfg();
    if (!c.enabled || !/^https?:\/\//.test(c.url || '')) return false;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
        const r = await fetch(c.url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: ctrl.signal,
        });
        logger.info(`[andromeda] ${body.event} ${body.sale_id} R$${body.total_price} → ${r.status}`);
        return r.ok;
    } catch (err) {
        logger.warn(`[andromeda] ${body.event} ${body.sale_id} falhou: ${err.message}`);
        return false;
    } finally { clearTimeout(t); }
}

async function productName(productId) {
    if (!productId) return null;
    try { const { rows: [p] } = await db.query(`SELECT name FROM products WHERE id = $1`, [productId]); return p ? p.name : null; } catch (_) { return null; }
}

// Líquido REAL + forma de pagamento, pelo PaymentIntent
async function netFromStripe(piId) {
    const sp = require('./stripe-pix');
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const pi = await sp.api('GET', '/payment_intents/' + encodeURIComponent(piId)
                + '?expand[]=latest_charge.balance_transaction');
            const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
            const method = ch && ch.payment_method_details ? ch.payment_method_details.type : null;
            const bt = ch && ch.balance_transaction && typeof ch.balance_transaction === 'object' ? ch.balance_transaction : null;
            if (bt && typeof bt.net === 'number') return { net: bt.net / 100, method };
            if (attempt < 2) await new Promise(r => setTimeout(r, 5000)); // saldo ainda processando
            else return { net: null, method };
        } catch (err) {
            logger.warn('[andromeda] líquido da Stripe: ' + err.message);
            return { net: null, method: null };
        }
    }
    return { net: null, method: null };
}

function estimate(total, method, c) {
    const fee = method === 'card'
        ? total * (Number(c.card_pct) || 0) / 100 + (Number(c.card_fixed) || 0)
        : total * (Number(c.pix_pct) || 0) / 100;
    return Math.max(0, Math.round((total - fee) * 100) / 100);
}

function base(sale, event, productNameStr, method) {
    return {
        event,
        sale_id: 'stripe_' + sale.sale_id,
        total_price: sale.sale_amount,
        created_at: new Date().toISOString(),
        payment_method: method === 'card' ? 'CREDIT_CARD' : 'PIX',
        products: [{ name: productNameStr || 'Produto' }],
        customer: { name: sale.customer && sale.customer.name || null, email: sale.customer && sale.customer.email || null },
        gateway: 'stripe',
    };
}

// Nome DISCRETO pra notificação da Andrômeda (celular pessoal do dono): nada sugestivo.
// Acesso VIP · Acesso Premium · Grupos · Passe · Atendimento · Pacote digital · Presente · Galeria · Acesso
async function neutralName(pid, sale, realName) {
    try {
        const { rows: [p] } = await db.query(
            `SELECT p.name, p.product_type, p.is_chat_plan, p.is_group_pass, p.extra_data,
                    EXISTS (SELECT 1 FROM groups g WHERE g.product_id = p.id) AS has_group
               FROM products p WHERE p.id = $1`, [pid]);
        if (!p) return 'Acesso';
        const x = p.extra_data || {};
        if (x.kind === 'gift') return 'Presente';
        if (p.product_type === 'video_call') return 'Atendimento';
        if (p.is_chat_plan) {
            let off = '';
            const oid = sale.items && sale.items[0] && sale.items[0].offer_id;
            if (oid) {
                const { rows: [o] } = await db.query(`SELECT offer_name FROM product_offers WHERE offer_id = $1 LIMIT 1`, [oid]).catch(() => ({ rows: [] }));
                off = o && o.offer_name || '';
            }
            return /prem|upgrade/i.test(off) || (!off && Number(sale.sale_amount) >= 40) ? 'Acesso Premium' : 'Acesso VIP';
        }
        if (p.is_group_pass) return 'Passe';
        if (p.has_group) return 'Grupos';
        if (/encontro/i.test(p.name)) return 'Acesso';
        if (/v[ií]deo|live/i.test(p.name)) return 'Galeria';
        return 'Pacote digital';
    } catch (_) { return 'Acesso'; }
}

// sale = venda normalizada (lib/gateways/stripe.js / stripe-pix.saleFromPI); summary = retorno do processSale
function forward(sale, summary) {
    (async () => {
        if (!sale || sale.gateway !== 'stripe' || !sale.sale_id) return;
        const pid = summary && ((summary.granted_product_ids || [])[0] || summary.product_id) || null;
        let name = await productName(pid);
        if (!name && sale.items && sale.items[0]) {
            try {
                const { rows: [p] } = await db.query(
                    `SELECT p.name FROM product_offers po JOIN products p ON p.id = po.product_id
                      WHERE po.offer_id = $1 LIMIT 1`, [sale.items[0].offer_id]);
                name = p ? p.name : null;
            } catch (_) {}
        }
        let npid = pid;
        if (!npid && sale.items && sale.items[0] && sale.items[0].offer_id) {
            try {
                const { rows: [po] } = await db.query(`SELECT product_id FROM product_offers WHERE offer_id = $1 LIMIT 1`, [sale.items[0].offer_id]);
                npid = po ? po.product_id : null;
            } catch (_) {}
        }
        name = await neutralName(npid, sale, name);
        if (sale.event === 'pending') {
            const pb = base(sale, 'PIX_GENERATED', name, 'pix');
            pb.commission = estimate(Number(sale.sale_amount) || 0, 'pix', await cfg()); // sem isso a Andrômeda aplica a taxa da Kirvano
            return post(pb);
        }
        if (sale.event === 'approved') {
            if (!summary || !(summary.granted_product_ids || []).length) return; // duplicado/reenvio: não repassa
            const c = await cfg();
            const { net, method } = /^pi_/.test(sale.sale_id) ? await netFromStripe(sale.sale_id) : { net: null, method: null };
            if (net != null) db.query(`UPDATE user_access SET net_amount = $1 WHERE gateway = 'stripe' AND sale_id = $2`, [net, sale.sale_id]).catch(() => {});
            const m = method || (sale.payment && sale.payment.method === 'card' ? 'card' : 'pix');
            const body = base(sale, 'SALE_APPROVED', name, m);
            body.commission = net != null ? net : estimate(Number(sale.sale_amount) || 0, m, c);
            body.commission_source = net != null ? 'stripe' : 'estimativa';
            return post(body);
        }
        if (sale.event === 'refunded' || sale.event === 'chargeback') {
            return post(base(sale, sale.event === 'chargeback' ? 'SALE_CHARGEBACK' : 'SALE_REFUNDED', name, 'pix'));
        }
    })().catch(err => logger.warn('[andromeda] ' + err.message));
}

module.exports = { forward };
