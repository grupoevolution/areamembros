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

async function pixApprove(pi) {
    const sp = require('../lib/stripe-pix');
    const sale = sp.saleFromPI(pi, 'approved');
    if (!sale) return null;
    const { processSale } = require('../lib/sales-processor');
    const summary = await processSale(sale);
    try { require('../lib/andromeda-forward').forward(sale, summary); } catch (_) {}
    if (summary && (summary.granted_product_ids || []).length) {
        (async () => {
            let name = null;
            try { const { rows: [p] } = await db.query(`SELECT name FROM products WHERE id = $1`, [summary.granted_product_ids[0]]); name = p && p.name; } catch (_) {}
            const ok = await require('../lib/meta-pixel').sendServerPurchase({
                email: sale.customer.email, saleId: sale.sale_id, value: sale.sale_amount, currency: 'BRL', contentName: name, gateway: 'stripe',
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

router.get('/stripe-pix/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^pi_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ success: false });
    try {
        const pi = await require('../lib/stripe-pix').getPI(id);
        if ((pi.metadata || {}).src !== 'app_pix') return res.status(404).json({ success: false });
        if (pi.status === 'succeeded') {
            try { await pixApprove(pi); } catch (e) { logger.warn('[stripe-pix] liberar: ' + e.message); }
            return res.json({ success: true, status: 'paid' });
        }
        return res.json({ success: true, status: pi.status === 'canceled' ? 'canceled' : 'waiting' });
    } catch (_) {
        return res.json({ success: true, status: 'waiting' });
    }
});

module.exports = router;
module.exports.pixApprove = pixApprove;
