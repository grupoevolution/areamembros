/**
 * routes/user-stripe-pix.js — PIX DA STRIPE DENTRO DO APP (popup)
 * POST /api/user/stripe-pix { k: oferta Kirvano do par, ref: carimbo, email? } → código copia-e-cola
 * GET  /api/user/stripe-pix/:id → status (pagou = libera na hora, sem esperar o webhook)
 */
const express = require('express');
const router = express.Router();
const db = require('../db');
const { logger } = require('../lib/logger');
const { optionalUser } = require('../lib/user-auth');

const _pixRate = new Map();
const _piSeen = new Map();

async function pixApprove(pi) {
    const sp = require('../lib/stripe-pix');
    if ((pi.metadata || {}).v === '2') require('../lib/app-checkout').logPaid(pi.id).catch(() => {});
    const sale = sp.saleFromPI(pi, 'approved');
    if (!sale) return null;
    const { processSale } = require('../lib/sales-processor');
    const summary = await processSale(sale);
    try { require('../lib/andromeda-forward').forward(sale, summary); } catch (_) {}
    if (summary && (summary.granted_product_ids || []).length) {
        (async () => {
            let name = null;
            try { const { rows: [p] } = await db.query(`SELECT name FROM products WHERE id = $1`, [summary.granted_product_ids[0]]); name = p && p.name; } catch (_) {}
            // página do Pix (lib/pay-page.js): exibiu este pedido → evento com o endereço dela; devia e não exibiu → não sai
            const src = await require('../lib/pay-page').sourceFor(sale.sale_id);
            if (src && src.skip) { logger.info(`[stripe-pix] Purchase não enviado (página do Pix não exibiu): ${sale.sale_id}`); return; }
            const ok = await require('../lib/meta-pixel').sendServerPurchase({
                email: sale.customer.email, visitorId: sale.vid, saleId: sale.sale_id, value: sale.sale_amount, currency: 'BRL', contentName: name, gateway: 'stripe',
                sourceUrl: src && src.url,
            });
            logger.info(`[stripe-pix] Purchase pro Facebook ${ok ? 'enviado' : 'NÃO enviado'}: ${sale.sale_id}`);
        })().catch(() => {});
    }
    return summary;
}

router.post('/stripe-pix', optionalUser, async (req, res) => {
    try {
        let email = (req.user?.email || '').toLowerCase().trim();
        if (!email || email.endsWith('@preview.local')) {
            const b = String(req.body?.email || '').toLowerCase().trim();
            email = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(b) && !b.endsWith('@preview.local') ? b : '';
        }
        if (!email) return res.status(400).json({ success: false, error: 'email' });
        const now = Date.now();
        const hits = (_pixRate.get(email) || []).filter(t => now - t < 600000);
        if (hits.length >= 6) return res.status(429).json({ success: false, error: 'Muitas tentativas. Espere uns minutos.' });
        hits.push(now); _pixRate.set(email, hits);
        if (_pixRate.size > 20000) _pixRate.clear();
        const ref = String(req.body?.ref || '');
        const link = await require('../lib/gateway-split').findLink(req.body?.k, ref);
        if (!link || !link.pix_app || !link.amount) return res.status(404).json({ success: false, error: 'off' });
        const utm = ref.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
        const sp = require('../lib/stripe-pix');
        const r = await sp.createPix({ link, email, utm });
        // Pix PENDENTE: suporte avisa + modelo chama se não pagar (igual Kirvano)
        if (r.pi.status === 'requires_action') {
            const sale = sp.saleFromPI(r.pi, 'pending');
            if (sale) require('../lib/sales-processor').processSale(sale)
                .then(sum => { try { require('../lib/andromeda-forward').forward(sale, sum); } catch (_) {} })
                .catch(e => logger.warn('[stripe-pix] pendente: ' + e.message));
        }
        // PIXEL: "Pix gerado" = InitiateCheckout pro pixel da BM do lead (sem esperar)
        require('../lib/meta-pixel').sendServerEvent({ eventName: 'InitiateCheckout', email, eventId: 'pixgen_' + r.pi.id,
            value: link.amount, currency: 'BRL', contentName: link.title || null }).catch(() => {});
        logger.info(`[stripe-pix] Pix gerado ${r.pi.id} R$${link.amount} → ${email}`);
        return res.json({ success: true, id: r.pi.id, code: r.code, expires_at: r.expires_at, qr: r.qr_png, amount: link.amount });
    } catch (err) {
        logger.warn('[stripe-pix] gerar: ' + err.message);
        return res.status(502).json({ success: false, error: 'Não deu pra gerar o Pix agora.' });
    }
});

// ═══════════ CHECKOUT NO APP POR CATEGORIA (lib/app-checkout.js) ═══════════
function leadEmail(req, bodyEmail) {
    let email = (req.user?.email || '').toLowerCase().trim();
    if (!email || email.endsWith('@preview.local')) {
        const b = String(bodyEmail || '').toLowerCase().trim();
        email = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(b) && !b.endsWith('@preview.local') ? b : '';
    }
    return email;
}
function leadCity(req) {
    try { return require('../lib/geo').resolveCity((req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString()) || ''; }
    catch (_) { return ''; }
}
// O que o app pode ver (sem ids de oferta)
function publicView(r) {
    const v = {
        cat: r.cat, product_id: r.product_id, price: r.price, old: r.old, title: r.title, sub: r.sub, tag: r.tag,
        badge: r.badge, photos: r.photos, faces: r.faces, enter: r.enter, model: r.model, likes: r.likes,
        sel: r.sel, vit: r.vit, variant: r.variant, days: r.days || (r.plans && (r.plans.vip.days || r.plans.prem.days)) || null,
    };
    if (r.plans) v.plans = { vip: { price: r.plans.vip.price, old: r.plans.vip.old, url: r.plans.vip.url || null }, prem: { price: r.plans.prem.price, old: r.plans.prem.old, url: r.plans.prem.url || null } }; // url = link do cartão do plano escolhido
    if (r.upgrade && r.items && r.items[0]) v.card_url = 'https://pay.kirvano.com/' + r.items[0].offer_id; // upgrade VIP→Premium
    if (r.bk) v.bk = r.bk;
    if (r.no_card) v.no_card = true;
    if (r.bump) v.bump = { price: r.bump.price, old: r.bump.old, title: r.bump.title, sub: r.bump.sub, img: r.bump.img, rb: r.bump.rb, name: r.bump.name };
    return v;
}

router.get('/checkout', optionalUser, async (req, res) => {
    try {
        const r = await require('../lib/app-checkout').resolve({
            url: req.query.u, ref: req.query.ref, vid: req.query.vid,
            email: leadEmail(req, req.query.e), city: leadCity(req),
        });
        if (!r) return res.json({ success: true, on: false });
        return res.json({ success: true, on: true, ck: publicView(r) });
    } catch (err) {
        logger.warn('[checkout] montar: ' + err.message);
        return res.json({ success: true, on: false });
    }
});

// Só o Pix mais recente guarda o código (supersedePix apaga o dos anteriores) → na prática mostra o ÚLTIMO gerado.
async function pixLock(email, min) {
    try {
        const { rows } = await db.query(
            `SELECT n.sale_id, n.pix_code, n.amount, n.created_at FROM pix_pending_notices n
              WHERE n.gateway = 'stripe' AND LOWER(n.customer_email) = $1 AND n.created_at > NOW() - INTERVAL '15 minutes'
                AND NOT EXISTS (SELECT 1 FROM processed_sales ps WHERE ps.gateway = 'stripe' AND ps.sale_id = n.sale_id AND ps.done = true)
              ORDER BY n.created_at DESC`, [email]);
        if (rows.length < (min || 3)) return null;
        const valid = rows.filter(r => r.pix_code && Date.now() - new Date(r.created_at).getTime() < 13 * 60000)
            .sort((a, b) => (parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0));
        const r = valid[0];
        if (!r) return null; // os que geraram já venceram: deixa gerar
        return { id: r.sale_id, code: r.pix_code, total: parseFloat(r.amount) || 0,
                 expires_at: Math.floor(new Date(r.created_at).getTime() / 1000) + 900 };
    } catch (_) { return null; }
}

router.post('/checkout/pix', optionalUser, async (req, res) => {
    try {
        const b = req.body || {};
        const email = leadEmail(req, b.email);
        if (!email) return res.status(400).json({ success: false, error: 'email' });
        // TRAVA (14/12, pedido do dono): 3+ Pix sem pagar nos últimos 15 min → não gera outro;
        // devolve o último Pix que ainda vale, pra ele pagar (não manda pra Kirvano)
        const post = /^pi_[A-Za-z0-9]+$/.test(String(b.post || '')) ? String(b.post) : '';
        const lock = post ? null : await pixLock(email);
        if (lock) return res.json({ success: false, locked: true, pending: lock });
        const now = Date.now();
        const hits = (_pixRate.get(email) || []).filter(t => now - t < 600000);
        if (hits.length >= 6) return res.status(429).json({ success: false, locked: true, pending: await pixLock(email, 1), error: 'Você já gerou vários Pix. Pague um deles ou espere uns minutos.' });
        hits.push(now); _pixRate.set(email, hits);
        if (_pixRate.size > 20000) _pixRate.clear();
        const ck = require('../lib/app-checkout');
        const ref = String(b.ref || '').slice(0, 60);
        // OFERTA PÓS-COMPRA: o preço é refeito aqui a partir do Pix pago (o app só manda o id)
        const po = post ? await require('../lib/post-offer').forPix(post, email) : null;
        if (post && !po) return res.status(410).json({ success: false, error: 'Essa oferta já acabou.' });
        const r = await ck.resolve({ url: po ? po.url : b.u, ref: po ? 'pos' : ref, vid: b.vid, email, city: leadCity(req) });
        if (!r || (po && r.plans)) return res.status(404).json({ success: false, error: 'off' });
        if (po) { r.price = po.price; r.items[0].amount = po.price; r.vit = null; r.bump = null; r.days = null; r.cat = 'pos'; }
        const { items, total } = po ? ck.buildItems(r, {}) : ck.buildItems(r, { plan: b.plan, bump: b.bump === true, vit: b.vit === true });
        const utm = ref.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
        const sp = require('../lib/stripe-pix');
        const out = await sp.createPixItems({
            items, total, email, utm,
            // base = preço só do produto principal (sem vitalício/caixinha): o suporte mostra no botão "pagar só…"
            extra: { vid: String(b.vid || '').slice(0, 80), cat: r.cat, var: r.variant, base: String(Math.round((items[0].amount - (items[0].vit_extra || 0)) * 100)) },
        });
        if (po) require('../lib/post-offer').note(email, 'pix', out.pi.id, total);
        else ck.logEvent({ vid: b.vid, email, cat: r.cat, variant: r.variant, product_id: r.product_id, step: 'pix',
                      amount: total, bump: items.length > 1, vit: items[0].lifetime === true, pi: out.pi.id, bk: r.bk });
        if (out.pi.status === 'requires_action') {
            const sale = sp.saleFromPI(out.pi, 'pending');
            if (sale) require('../lib/sales-processor').processSale(sale)
                .then(sum => { try { require('../lib/andromeda-forward').forward(sale, sum); } catch (_) {} })
                .catch(e => logger.warn('[checkout] pendente: ' + e.message));
        }
        // página do Pix ligada pra este lead → o "Pix gerado" sai quando ELA exibir o código (com o endereço dela)
        const pg = await require('../lib/pay-page').register({ pi: out.pi.id, email, vid: b.vid, appHost: req.get('host'),
            expiresAt: out.expires_at, value: total, name: items[0].name });
        if (!pg) require('../lib/meta-pixel').sendServerEvent({ eventName: 'InitiateCheckout', email, visitorId: b.vid, eventId: 'pixgen_' + out.pi.id,
            value: total, currency: 'BRL', contentName: items[0].name }).catch(() => {});
        logger.info(`[checkout] Pix ${out.pi.id} ${r.cat}/${r.variant} R$${total} (${items.length} itens) → ${email}`);
        return res.json({ success: true, id: out.pi.id, code: out.code, expires_at: out.expires_at, qr: out.qr_png, total, pg: pg || undefined,
                          items: [].concat(...items.map(i => i.lifetime && i.vit_extra
                              ? [{ name: i.name.replace(/ VITALÍCIO$/, ''), amount: Math.round((i.amount - i.vit_extra) * 100) / 100 }, { name: '♾️ Vitalício (nunca vence)', amount: i.vit_extra }]
                              : [{ name: i.name, amount: i.amount }])) });
    } catch (err) {
        logger.warn('[checkout] gerar: ' + err.message);
        return res.status(502).json({ success: false, error: 'Não deu pra gerar o Pix agora.' });
    }
});

// OFERTA PÓS-COMPRA: o app pergunta logo depois do "Pagamento confirmado" (lib/post-offer.js)
router.get('/checkout/post-offer', optionalUser, async (req, res) => {
    try {
        const o = await require('../lib/post-offer').forPopup(String(req.query.pi || ''), { vid: req.query.vid, city: leadCity(req) });
        return res.json({ success: true, show: !!o, offer: o || undefined });
    } catch (err) {
        logger.warn('[pós-compra] ' + err.message);
        return res.json({ success: true, show: false });
    }
});
router.post('/checkout/post-offer/tap', optionalUser, async (req, res) => {
    const email = leadEmail(req, (req.body || {}).email);
    if (email) require('../lib/post-offer').note(email, 'tap', String((req.body || {}).pi || '').slice(0, 90));
    res.json({ success: true });
});

// Passos do lead (sendBeacon): open / pre_yes / pre_no / card
router.post('/checkout/event', optionalUser, async (req, res) => {
    const b = req.body || {};
    if (['open', 'pre_yes', 'pre_no', 'card'].includes(b.step)) {
        require('../lib/app-checkout').logEvent({ vid: b.vid, email: leadEmail(req, b.email), cat: b.cat, variant: b.variant,
            product_id: b.product_id, step: b.step, amount: b.amount, bump: b.bump === true, vit: b.vit === true, bk: b.bk });
    }
    res.json({ success: true });
});

router.get('/stripe-pix/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^pi_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ success: false });
    try {
        // já liberou (webhook ou outro poll)? responde daqui, sem ir na Stripe
        const { rows: done } = await db.query(
            `SELECT 1 FROM processed_sales WHERE gateway = 'stripe' AND sale_id = $1 AND done = true LIMIT 1`, [id]).catch(() => ({ rows: [] }));
        if (done.length) return res.json({ success: true, status: 'paid' });
        // Stripe no máx. a cada 10s por Pix (o app consulta a cada 4s)
        const last = _piSeen.get(id) || 0;
        if (Date.now() - last < (req.query.m ? 3000 : 10000)) return res.json({ success: true, status: 'waiting' }); // m=1 = toque no "Já paguei"
        _piSeen.set(id, Date.now());
        if (_piSeen.size > 5000) _piSeen.clear();
        const pi = await require('../lib/stripe-pix').getPI(id);
        if ((pi.metadata || {}).src !== 'app_pix') return res.status(404).json({ success: false });
        if (pi.status === 'succeeded') {
            let sum = null;
            try { sum = await pixApprove(pi); } catch (e) { logger.warn('[stripe-pix] liberar: ' + e.message); }
            // pagou mas não liberou (bloqueado, produto sem cadastro, erro) → app manda pro suporte
            const ok = sum && (sum.accesses_granted > 0 || sum.accesses_already_existed > 0);
            return res.json({ success: true, status: ok ? 'paid' : 'review' });
        }
        return res.json({ success: true, status: pi.status === 'canceled' ? 'canceled' : 'waiting' });
    } catch (_) {
        return res.json({ success: true, status: 'waiting' });
    }
});

module.exports = router;
module.exports.pixApprove = pixApprove;
