/**
 * lib/stripe-pix.js — Pix da Stripe gerado DENTRO do app (popup), sem página da Stripe.
 *
 * Chave restrita (rk_live_, só PaymentIntents: gravação) em system_settings.stripe_pix_key.
 * Fluxo: app pede o Pix → criamos um PaymentIntent pix confirmado → devolvemos o código
 * copia-e-cola → registramos como Pix PENDENTE (suporte + modelo chamam se não pagar) →
 * o app consulta o status a cada poucos segundos; pagou → libera na hora (o webhook
 * payment_intent.succeeded libera também; o dedupe de venda evita dobrar).
 */
const db = require('../db');
const { logger } = require('./logger');

let keyCache = { val: null, at: 0 };
async function getKey() {
    if (keyCache.at && Date.now() - keyCache.at < 30000) return keyCache.val;
    try {
        const { rows: [r] } = await db.query(`SELECT value FROM system_settings WHERE key = 'stripe_pix_key'`);
        const v = r && typeof r.value === 'string' ? r.value : null;
        keyCache = { val: v && /^(rk|sk)_(live|test)_/.test(v) ? v : null, at: Date.now() };
    } catch (_) { keyCache = { val: null, at: Date.now() }; }
    return keyCache.val;
}
async function saveKey(key, by) {
    await db.query(
        `INSERT INTO system_settings (key, value, description, updated_by, updated_at)
         VALUES ('stripe_pix_key', $1::jsonb, 'Chave restrita da Stripe (Pix no app)', $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [JSON.stringify(key), by || 'admin']);
    keyCache = { val: null, at: 0 };
}

function form(obj, prefix, out) {
    out = out || [];
    for (const [k, v] of Object.entries(obj)) {
        if (v == null) continue;
        const name = prefix ? `${prefix}[${k}]` : k;
        if (Array.isArray(v)) v.forEach(x => out.push(encodeURIComponent(name + '[]') + '=' + encodeURIComponent(x)));
        else if (typeof v === 'object') form(v, name, out);
        else out.push(encodeURIComponent(name) + '=' + encodeURIComponent(v));
    }
    return out.join('&');
}

async function api(method, path, body, idem) {
    const key = await getKey();
    if (!key) throw new Error('sem chave');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
        const headers = { Authorization: 'Bearer ' + key };
        if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
        if (idem) headers['Idempotency-Key'] = idem;
        const r = await fetch('https://api.stripe.com/v1' + path, { method, headers, body: body ? form(body) : undefined, signal: ctrl.signal });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
        return j;
    } finally { clearTimeout(t); }
}

// Venda normalizada (mesmo formato do adaptador) a partir do PaymentIntent do app
function saleFromPI(pi, event) {
    const md = pi.metadata || {};
    if (md.src !== 'app_pix' || !md.kirvano_id) return null;
    const qr = pi.next_action && pi.next_action.pix_display_qr_code;
    return {
        gateway: 'stripe',
        event,
        payment: { method: 'pix', pix_code: event === 'pending' && qr ? qr.data : null, pix_url: null },
        sale_id: pi.id,
        sale_amount: (pi.amount || 0) / 100,
        sale_net_amount: Math.round((pi.amount || 0) * 0.9881) / 100, // estimativa; o real vem depois
        utm_content: md.utm ? String(md.utm).slice(0, 120) : null,
        vid: md.vid ? String(md.vid).slice(0, 80) : null, // visita que gerou o Pix (pixel da campanha certa)
        customer: { email: md.email ? String(md.email).toLowerCase().trim() : null, name: null, phone: null, document: null },
        // checkout no app (v2): vários itens (produto + caixinha + vitalício)
        items: md.items ? require('./app-checkout').unpackItems(md.items) : [{ offer_id: md.kirvano_id, lookup_gateway: 'kirvano' }],
        base_amount: parseInt(md.base, 10) > 0 ? parseInt(md.base, 10) / 100 : null,
        raw: { id: pi.id, status: pi.status, src: 'app_pix' },
    };
}

// NUNCA mandar nome de produto pra Stripe: só "Acesso digital" + código (id do produto no painel).
// Sem receipt_email: a Stripe não manda recibo com descrição pro cliente.
function neutralDesc(ids) {
    const c = [...new Set((ids || []).map(x => parseInt(x, 10)).filter(x => x > 0))].map(x => 'P' + x);
    return 'Acesso digital' + (c.length ? ' ' + c.join('+') : '');
}

async function createPix({ link, email, utm }) {
    const cents = Math.round(Number(link.amount) * 100);
    if (!(cents >= 100)) throw new Error('valor do Pix não configurado');
    // mesmo lead + mesmo produto em 5 min = mesmo Pix (toque duplo não gera 2)
    const idem = 'apppix_' + require('crypto').createHash('md5')
        .update(email + '|' + link.kirvano_id + '|' + cents + '|' + (utm || '') + '|' + Math.floor(Date.now() / 300000)).digest('hex');
    const body = {
        amount: cents, currency: 'brl', confirm: 'true',
        payment_method_types: ['pix'],
        payment_method_data: { type: 'pix', billing_details: { email } },
        payment_method_options: { pix: { expires_after_seconds: 900 } },
        description: neutralDesc([link.product_id]),
        metadata: { src: 'app_pix', kirvano_id: link.kirvano_id, email, utm: utm || '' },
    };
    let pi = await api('POST', '/payment_intents', body, idem);
    if (pi.status !== 'requires_action') pi = await api('POST', '/payment_intents', body, idem + '_' + Date.now());
    const qr = pi.next_action && pi.next_action.pix_display_qr_code;
    if (!qr || !qr.data) throw new Error('Stripe não devolveu o código Pix (status ' + pi.status + ')');
    return { pi, code: qr.data, expires_at: qr.expires_at || null, qr_png: qr.image_url_png || null };
}

// Checkout no app (lib/app-checkout.js): valor e itens já calculados no servidor
async function createPixItems({ items, total, email, utm, description, extra }) {
    const cents = Math.round(Number(total) * 100);
    if (!(cents >= 100)) throw new Error('valor inválido');
    const packed = require('./app-checkout').packItems(items);
    const idem = 'appck_' + require('crypto').createHash('md5')
        .update(email + '|' + packed + '|' + (utm || '') + '|' + JSON.stringify(extra || {}) + '|' + Math.floor(Date.now() / 300000)).digest('hex');
    const body = {
        amount: cents, currency: 'brl', confirm: 'true',
        payment_method_types: ['pix'],
        payment_method_data: { type: 'pix', billing_details: { email } },
        payment_method_options: { pix: { expires_after_seconds: 900 } },
        description: neutralDesc(items.map(i => i.product_id)),
        metadata: Object.assign({ src: 'app_pix', v: '2', kirvano_id: items[0].offer_id, items: packed, email, utm: utm || '' }, extra || {}),
    };
    let pi = await api('POST', '/payment_intents', body, idem);
    // mesma chave devolveu um Pix já pago/cancelado (recompra em 5 min) → Pix novo
    if (pi.status !== 'requires_action') pi = await api('POST', '/payment_intents', body, idem + '_' + Date.now());
    const qr = pi.next_action && pi.next_action.pix_display_qr_code;
    if (!qr || !qr.data) throw new Error('Stripe não devolveu o código Pix (status ' + pi.status + ')');
    return { pi, code: qr.data, expires_at: qr.expires_at || null, qr_png: qr.image_url_png || null };
}

async function getPI(id) { return api('GET', '/payment_intents/' + encodeURIComponent(id)); }

module.exports = { neutralDesc, api, getKey, saveKey, createPix, createPixItems, getPI, saleFromPI };
