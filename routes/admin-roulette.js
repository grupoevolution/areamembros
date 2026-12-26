/**
 * =============================================================================
 * routes/admin-roulette.js — NÚMEROS DA ROLETA VIP (painel)
 * =============================================================================
 *
 * Só leitura. Mostra pro dono, em português de gente, quanto a roleta girou:
 * quantos giros, o que saiu de prêmio, quantas chamadas ele já mandou o
 * cliente escolher (resgatadas) e quantos giros vieram de convite.
 *
 * Tudo em UMA ida ao banco por bloco, sem varrer tabela grande — as consultas
 * usam os índices que já existem (email/created_at).
 * =============================================================================
 */

const express = require('express');
const router = express.Router();
const db = require('../db');
const { logger } = require('../lib/logger');
const { requireAdmin } = require('../lib/auth');

// "Hoje" e "7 dias" sempre no fuso de Brasília (igual ao resto do sistema)
const TODAY_BR = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;
const DAY_BR = `(created_at AT TIME ZONE 'America/Sao_Paulo')::date`;

// Testes de crescimento (roleta × presente; convite de quem comprou): config + relatório por lado
router.get('/growth', requireAdmin, async (req, res) => {
    try {
        const growth = require('../lib/growth-tests');
        const re = /^\d{4}-\d{2}-\d{2}$/;
        const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
        const from = re.test(req.query.from || '') ? req.query.from : new Date(Date.now() - 3 * 3600000 - 13 * 86400000).toISOString().slice(0, 10);
        const to = re.test(req.query.to || '') ? req.query.to : today;
        const { rows: cfg } = await db.query(`SELECT key, value FROM gamification_config WHERE key IN ('roulette_gift', 'buyer_invite', 'post_offer')`);
        const val = k => (cfg.find(r => r.key === k) || {}).value || {};
        const { rows: groups } = await db.query(`SELECT id, name FROM groups WHERE active = true AND is_free = false AND product_id IS NOT NULL ORDER BY pinned DESC, display_order, id`);
        return res.json({
            success: true, from, to, groups,
            gift: { config: growth.sanitizeGift(val('roulette_gift')), rows: await growth.reportGift(from, to) },
            post: { config: require('../lib/post-offer').sanitize(val('post_offer')), rows: await require('../lib/post-offer').report(from, to).catch(() => []) },
            invite: { config: Object.assign(growth.sanitizeInvite(val('buyer_invite')), { card_image: String(val('buyer_invite').card_image || '') }), rows: await growth.reportInvite(from, to) },
        });
    } catch (err) {
        require('../lib/logger').logger.error('[testes] relatório:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

router.get('/stats', requireAdmin, async (req, res) => {
    try {
        const { rows: [p] } = await db.query(`
            SELECT
                COUNT(*)::int                                                     AS total,
                COUNT(*) FILTER (WHERE ${DAY_BR} = ${TODAY_BR})::int              AS today,
                COUNT(*) FILTER (WHERE ${DAY_BR} > ${TODAY_BR} - 7)::int          AS last7,
                COUNT(*) FILTER (WHERE kind = 'call')::int                        AS call_total,
                COUNT(*) FILTER (WHERE kind = 'call' AND claimed = true)::int     AS call_claimed,
                COUNT(*) FILTER (WHERE kind = 'content')::int                     AS content_total,
                COUNT(*) FILTER (WHERE kind = 'spin')::int                        AS spin_total,
                COUNT(DISTINCT LOWER(email))::int                                 AS people
            FROM roulette_prizes
        `);

        // Só visitas que VIRARAM giro (credited) — visita com teto do dia
        // estourado não credita e não pode inflar o "giros por convite".
        const { rows: [r] } = await db.query(`
            SELECT
                COUNT(*) FILTER (WHERE credited = true)::int         AS total,
                COUNT(*) FILTER (WHERE credited = true
                                 AND ${DAY_BR} = ${TODAY_BR})::int   AS today
            FROM roulette_ref_visits
        `);

        return res.json({
            success: true,
            stats: {
                spins_total: p?.total || 0,
                spins_today: p?.today || 0,
                spins_7d: p?.last7 || 0,
                prize_call: p?.call_total || 0,
                prize_call_claimed: p?.call_claimed || 0,
                prize_content: p?.content_total || 0,
                prize_spin: p?.spin_total || 0,
                people: p?.people || 0,
                ref_total: r?.total || 0,
                ref_today: r?.today || 0,
            },
        });
    } catch (err) {
        // Tabela ainda não existe (deploy antigo) → devolve zeros em vez de erro.
        if (err.code === '42P01') {
            return res.json({ success: true, stats: null, pending: true });
        }
        logger.error('[roleta/stats]', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

module.exports = router;
