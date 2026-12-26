/**
 * =============================================================================
 * routes/admin-funnels.js — CRUD de Funís
 * =============================================================================
 *
 * Funís são landings customizadas por link.
 * Cada funíl tem:
 *   - slug (URL: /f/SLUG)
 *   - produto destaque (opcional — aparece em destaque na landing)
 *   - chamada vinculada (opcional — dispara após login)
 *
 * Endpoints:
 *   GET    /api/admin/funnels                Lista todos
 *   GET    /api/admin/funnels/:id            Detalhe
 *   POST   /api/admin/funnels                Cria
 *   PUT    /api/admin/funnels/:id            Edita
 *   POST   /api/admin/funnels/:id/toggle     Ativa/desativa
 *   DELETE /api/admin/funnels/:id            Exclui
 *   GET    /api/admin/funnels/:id/stats      Stats (visitas, conversões)
 * =============================================================================
 */

const express = require('express');
const router = express.Router();
const db = require('../db');
const { logger } = require('../lib/logger');
const { requireAdmin } = require('../lib/auth');


function sanitizeSlug(input) {
    return String(input || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
}


// GET /api/admin/funnels — lista
router.get('/', requireAdmin, async (req, res) => {
    try {
        const { rows } = await db.query(`
            SELECT f.*,
                   p.name AS featured_product_name,
                   p.banner_url AS featured_product_banner,
                   v.model_name AS video_call_model_name,
                   v.slug AS video_call_slug,
                   (SELECT COUNT(*)::int FROM funnel_visits fv WHERE fv.funnel_id = f.id) AS visits_total,
                   (SELECT COUNT(*)::int FROM funnel_visits fv WHERE fv.funnel_id = f.id AND fv.converted = true) AS conversions
            FROM funnels f
            LEFT JOIN products p ON p.id = f.featured_product_id
            LEFT JOIN video_calls v ON v.id = f.video_call_id
            ORDER BY f.created_at DESC
        `);
        return res.json({ success: true, funnels: rows });
    } catch (err) {
        logger.error('Erro listando funís:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// GET /:id
router.get('/:id', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rows } = await db.query(`SELECT * FROM funnels WHERE id = $1`, [id]);
        if (!rows.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, funnel: rows[0] });
    } catch (err) {
        logger.error('Erro buscando funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// POST — cria
router.post('/', requireAdmin, async (req, res) => {
    try {
        const { slug, name, description, featured_product_id, video_call_id, active,
                entry_type, entry_product_id, entry_category_id, entry_chat_id, entry_group_id,
                pressel_enabled, pressel_config, visible_chat_ids } = req.body || {};
        const cleanSlug = sanitizeSlug(slug || name);
        if (!cleanSlug) return res.status(400).json({ success: false, error: 'Slug inválido' });
        if (!name || name.trim().length < 1) return res.status(400).json({ success: false, error: 'Nome obrigatório' });

        const { rows: dup } = await db.query('SELECT id FROM funnels WHERE slug = $1', [cleanSlug]);
        if (dup.length) return res.status(400).json({ success: false, error: 'Slug já existe' });

        const fpId = featured_product_id ? parseInt(featured_product_id, 10) : null;
        const vcId = video_call_id ? parseInt(video_call_id, 10) : null;
        const entryT = ['home', 'product', 'category', 'chat', 'chat_list', 'videos', 'group', 'group_list', 'encounters'].includes(entry_type) ? entry_type : 'home';
        const entryP = entry_product_id ? parseInt(entry_product_id, 10) : null;
        const entryC = entry_category_id ? parseInt(entry_category_id, 10) : null;
        const entryCh = entry_chat_id ? parseInt(entry_chat_id, 10) : null;
        const entryG = entry_group_id ? parseInt(entry_group_id, 10) : null;

        // conversas visíveis ANTES do e-mail (array de ids; vazio = sem restrição)
        const visIds = Array.isArray(visible_chat_ids)
            ? visible_chat_ids.map(v => parseInt(v, 10)).filter(Boolean).slice(0, 100)
            : null;

        const { rows } = await db.query(`
            INSERT INTO funnels (slug, name, description, featured_product_id, video_call_id, active,
                                 entry_type, entry_product_id, entry_category_id, entry_chat_id, entry_group_id,
                                 pressel_enabled, pressel_config, visible_chat_ids)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *
        `, [
            cleanSlug,
            name.trim().slice(0, 120),
            (description || '').trim().slice(0, 1000) || null,
            fpId,
            vcId,
            active !== false,
            entryT,
            entryP,
            entryC,
            entryCh,
            entryG,
            pressel_enabled === true,
            pressel_config ? JSON.stringify(pressel_config) : null,
            visIds && visIds.length ? JSON.stringify(visIds) : null,
        ]);

        return res.json({ success: true, funnel: rows[0] });
    } catch (err) {
        logger.error('Erro criando funíl:', err);
        return res.status(500).json({ success: false, error: err.message || 'Erro interno' });
    }
});


// PUT — edita
router.put('/:id', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { slug, name, description, featured_product_id, video_call_id, active,
                entry_type, entry_product_id, entry_category_id, entry_chat_id, entry_group_id,
                pressel_enabled, pressel_config, visible_chat_ids } = req.body || {};
        const updates = [];
        const values = [];
        let p = 1;

        if (entry_type !== undefined) {
            updates.push(`entry_type = $${p++}`);
            values.push(['home', 'product', 'category', 'chat', 'chat_list', 'videos', 'group', 'group_list', 'encounters'].includes(entry_type) ? entry_type : 'home');
        }
        if (entry_product_id !== undefined) {
            updates.push(`entry_product_id = $${p++}`);
            values.push(entry_product_id ? parseInt(entry_product_id, 10) : null);
        }
        if (entry_category_id !== undefined) {
            updates.push(`entry_category_id = $${p++}`);
            values.push(entry_category_id ? parseInt(entry_category_id, 10) : null);
        }
        if (entry_chat_id !== undefined) {
            updates.push(`entry_chat_id = $${p++}`);
            values.push(entry_chat_id ? parseInt(entry_chat_id, 10) : null);
        }
        if (entry_group_id !== undefined) {
            updates.push(`entry_group_id = $${p++}`);
            values.push(entry_group_id ? parseInt(entry_group_id, 10) : null);
        }

        if (slug !== undefined) {
            const clean = sanitizeSlug(slug);
            if (!clean) return res.status(400).json({ success: false, error: 'Slug inválido' });
            const { rows: dup } = await db.query('SELECT id FROM funnels WHERE slug = $1 AND id <> $2', [clean, id]);
            if (dup.length) return res.status(400).json({ success: false, error: 'Slug já existe' });
            updates.push(`slug = $${p++}`); values.push(clean);
        }
        if (name !== undefined) { updates.push(`name = $${p++}`); values.push(String(name).trim().slice(0, 120)); }
        if (description !== undefined) { updates.push(`description = $${p++}`); values.push((description || '').trim().slice(0, 1000) || null); }
        if (featured_product_id !== undefined) {
            const v = featured_product_id ? parseInt(featured_product_id, 10) : null;
            updates.push(`featured_product_id = $${p++}`); values.push(v);
        }
        if (video_call_id !== undefined) {
            const v = video_call_id ? parseInt(video_call_id, 10) : null;
            updates.push(`video_call_id = $${p++}`); values.push(v);
        }
        if (active !== undefined) { updates.push(`active = $${p++}`); values.push(!!active); }
        if (pressel_enabled !== undefined) { updates.push(`pressel_enabled = $${p++}`); values.push(pressel_enabled === true); }
        if (pressel_config !== undefined) { updates.push(`pressel_config = $${p++}::jsonb`); values.push(pressel_config ? JSON.stringify(pressel_config) : null); }
        if (visible_chat_ids !== undefined) {
            const visIds = Array.isArray(visible_chat_ids)
                ? visible_chat_ids.map(v => parseInt(v, 10)).filter(Boolean).slice(0, 100)
                : null;
            updates.push(`visible_chat_ids = $${p++}::jsonb`);
            values.push(visIds && visIds.length ? JSON.stringify(visIds) : null);
        }

        if (!updates.length) return res.status(400).json({ success: false, error: 'Nada pra atualizar' });
        updates.push('updated_at = NOW()');
        values.push(id);

        const { rows } = await db.query(
            `UPDATE funnels SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`,
            values
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, funnel: rows[0] });
    } catch (err) {
        logger.error('Erro atualizando funíl:', err);
        return res.status(500).json({ success: false, error: err.message || 'Erro interno' });
    }
});


// POST /:id/toggle
router.post('/:id/toggle', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rows } = await db.query(
            `UPDATE funnels SET active = NOT active, updated_at = NOW() WHERE id = $1 RETURNING active`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, active: rows[0].active });
    } catch (err) {
        logger.error('Erro toggle funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// DELETE
router.delete('/:id', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rowCount } = await db.query(`DELETE FROM funnels WHERE id = $1`, [id]);
        if (!rowCount) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, deleted: true });
    } catch (err) {
        logger.error('Erro deletando funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// GET /:id/stats — estatísticas com filtro de período
// Query params opcionais: ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusivos).
// Sem filtro = tudo. Retorna totais + série diária (pra gráfico e comparação
// de períodos no painel — o painel chama 2x pra comparar dois períodos).
router.get('/:id/stats', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const parseDay = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? s : null);
        const from = parseDay(req.query.from);
        const to = parseDay(req.query.to);
        const conds = ['funnel_id = $1'];
        const params = [id];
        if (from) { params.push(from); conds.push(`visited_at >= $${params.length}::date`); }
        if (to)   { params.push(to);   conds.push(`visited_at < ($${params.length}::date + INTERVAL '1 day')`); }
        const where = conds.join(' AND ');

        const { rows: stats } = await db.query(`
            SELECT
                COUNT(*)::int as visits_total,
                COUNT(DISTINCT ip)::int as unique_ips,
                COUNT(DISTINCT customer_email) FILTER (WHERE customer_email IS NOT NULL)::int as unique_emails,
                COUNT(*) FILTER (WHERE converted = true)::int as conversions
            FROM funnel_visits
            WHERE ${where}
        `, params);

        // Série diária — alimenta as barras e a comparação dia a dia
        const { rows: daily } = await db.query(`
            SELECT
                TO_CHAR(visited_at::date, 'YYYY-MM-DD') as day,
                COUNT(*)::int as visits,
                COUNT(DISTINCT ip)::int as unique_ips,
                COUNT(DISTINCT customer_email) FILTER (WHERE customer_email IS NOT NULL)::int as emails,
                COUNT(*) FILTER (WHERE converted = true)::int as conversions
            FROM funnel_visits
            WHERE ${where}
            GROUP BY visited_at::date
            ORDER BY visited_at::date
        `, params);

        const { rows: recent } = await db.query(`
            SELECT customer_email, ip, converted, visited_at, converted_at
            FROM funnel_visits
            WHERE ${where}
            ORDER BY visited_at DESC
            LIMIT 50
        `, params);

        return res.json({ success: true, stats: stats[0], daily, recent, from, to });
    } catch (err) {
        logger.error('Erro stats funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// TESTE A/B DE CONVERSA (lib/funnel-ab.js): metade dos leads vê a conversa
// atual, metade vê a cópia que manda a 1ª mensagem. Config + relatório.
// Fica FORA do salvar do funil de propósito: salvar o funil não mexe no teste.
// =============================================================================
router.get('/:id/ab-test', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const FAB = require('../lib/funnel-ab');
        const { rows } = await db.query(`SELECT ab_test, visible_chat_ids FROM funnels WHERE id = $1`, [id]);
        if (!rows.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
        const re = /^\d{4}-\d{2}-\d{2}$/;
        const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
        const to = re.test(req.query.to || '') ? req.query.to : today;
        const from = re.test(req.query.from || '') ? req.query.from : new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10);
        const report = await FAB.report(id, from, to).catch(e => { logger.warn('[funnel-ab] relatório: ' + e.message); return []; });
        const config = FAB.sanitize(rows[0].ab_test);
        // testes extras do mesmo funil (outra conversa × cópia): relatório de cada um
        const more_reports = [];
        for (let i = 0; i < (config.more || []).length; i++) more_reports.push(await FAB.report(FAB.moreKey(id, i), from, to).catch(() => []));
        return res.json({ success: true, config, from, to, report, more_reports });
    } catch (err) {
        logger.error('Erro no teste A/B do funil:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});
router.put('/:id/ab-test', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const FAB = require('../lib/funnel-ab');
        const cfg = FAB.sanitize(req.body || {});
        // o botão do painel não manda os testes extras: sem `more` no pedido, mantém os que já existem
        if (!Array.isArray((req.body || {}).more)) {
            const { rows: cur } = await db.query(`SELECT ab_test FROM funnels WHERE id = $1`, [id]);
            const old = cur.length ? FAB.sanitize(cur[0].ab_test).more : null;
            if (old && old.length) cfg.more = old;
        }
        for (const m of (cfg.more || [])) {
            if (!m.on) continue;
            const { rows: c2 } = await db.query(`SELECT id FROM chats WHERE id = $1 AND active = true`, [m.to]);
            if (!c2.length) return res.status(400).json({ success: false, error: 'A conversa de teste ' + m.to + ' não existe ou está inativa' });
        }
        if (cfg.on) {
            // a cópia precisa existir, estar ATIVA e a original precisa estar entre as conversas do funil
            const { rows: f } = await db.query(`SELECT visible_chat_ids FROM funnels WHERE id = $1`, [id]);
            if (!f.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
            const vis = Array.isArray(f[0].visible_chat_ids) ? f[0].visible_chat_ids.map(Number) : [];
            if (!vis.includes(cfg.from)) return res.status(400).json({ success: false, error: 'A conversa atual não está entre as conversas visíveis deste funil' });
            const { rows: c } = await db.query(`SELECT id FROM chats WHERE id = $1 AND active = true`, [cfg.to]);
            if (!c.length) return res.status(400).json({ success: false, error: 'A conversa de teste não existe ou está inativa' });
        }
        await db.query(`UPDATE funnels SET ab_test = $2::jsonb, updated_at = NOW() WHERE id = $1`, [id, JSON.stringify(cfg)]);
        FAB.invalidate();
        logger.info(`Teste A/B do funil ${id} salvo por ${req.admin && req.admin.username}: ${JSON.stringify(cfg)}`);
        return res.json({ success: true, config: cfg });
    } catch (err) {
        logger.error('Erro salvando teste A/B do funil:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// =============================================================================
// MÉTRICAS DETALHADAS — funil de conversão (chegou → email → PWA → comprou),
// receita, série por dia, distribuição por hora, progresso no chat e leads.
// =============================================================================
router.get('/:id/metrics', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const parseDay = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? s : null);
        const from = parseDay(req.query.from);
        const to = parseDay(req.query.to);
        const params = [id];
        const dc = [];
        if (from) { params.push(from); dc.push(`visited_at >= $${params.length}::date`); }
        if (to) { params.push(to); dc.push(`visited_at < ($${params.length}::date + INTERVAL '1 day')`); }
        const dwhere = dc.length ? ('AND ' + dc.join(' AND ')) : '';

        // Resumo (funil de conversão)
        const { rows: [summary] } = await db.reportQuery(`
            WITH visits AS (
                SELECT * FROM funnel_visits fv WHERE fv.funnel_id = $1 ${dwhere}
            ),
            emails AS (
                SELECT DISTINCT LOWER(customer_email) AS email FROM visits WHERE customer_email IS NOT NULL
            )
            SELECT
                (SELECT COUNT(*) FROM visits)::int AS visits,
                (SELECT COUNT(DISTINCT ip) FROM visits)::int AS unique_ips,
                (SELECT COUNT(*) FROM emails)::int AS emails,
                (SELECT COUNT(DISTINCT te.customer_email) FROM tracking_events te
                    JOIN emails e ON LOWER(te.customer_email) = e.email
                    WHERE te.event_type = 'pwa_app_installed')::int AS pwa_installs,
                -- só COMPRA de verdade (webhook): brinde da roleta/presente não conta
                (SELECT COUNT(DISTINCT LOWER(ua.email)) FROM user_access ua
                    JOIN emails e ON LOWER(ua.email) = e.email WHERE ua.status = 'active' AND ua.granted_by = 'webhook')::int AS buyers,
                (SELECT COALESCE(SUM(COALESCE((ua.metadata->>'item_amount')::numeric, ua.sale_amount)), 0) FROM user_access ua
                    JOIN emails e ON LOWER(ua.email) = e.email WHERE ua.status = 'active' AND ua.granted_by = 'webhook')::numeric AS revenue
        `, params);

        // Série por dia
        const { rows: daily } = await db.reportQuery(`
            SELECT TO_CHAR(visited_at::date, 'YYYY-MM-DD') AS day,
                   COUNT(*)::int AS visits,
                   COUNT(*) FILTER (WHERE converted = true)::int AS emails
            FROM funnel_visits fv WHERE fv.funnel_id = $1 ${dwhere}
            GROUP BY visited_at::date ORDER BY visited_at::date
        `, params);

        // Distribuição por HORA (Brasília = UTC-3)
        const { rows: hourly } = await db.reportQuery(`
            SELECT EXTRACT(HOUR FROM (visited_at - INTERVAL '3 hours'))::int AS hour, COUNT(*)::int AS visits
            FROM funnel_visits fv WHERE fv.funnel_id = $1 ${dwhere}
            GROUP BY 1 ORDER BY 1
        `, params);

        // Progresso no CHAT — conversas vinculadas ao funil (entrada + etapas 'chat')
        let chat_progress = [];
        try {
            const { rows: cp } = await db.reportQuery(`
                WITH funnel_chats AS (
                    SELECT entry_chat_id AS chat_id FROM funnels WHERE id = $1 AND entry_chat_id IS NOT NULL
                    UNION
                    SELECT chat_id FROM funnel_steps WHERE funnel_id = $1 AND type = 'chat' AND chat_id IS NOT NULL
                ),
                femails AS (
                    SELECT DISTINCT LOWER(customer_email) AS email FROM funnel_visits fv
                    WHERE fv.funnel_id = $1 AND customer_email IS NOT NULL ${dwhere}
                )
                SELECT ch.id, ch.name,
                    (SELECT COUNT(*) FROM chat_steps st WHERE st.chat_id = ch.id AND st.active = true AND COALESCE(st.flow,'open') = 'open')::int AS total_steps,
                    COUNT(s.id)::int AS sessions,
                    COALESCE(MAX(s.current_order), 0)::int AS max_step,
                    ROUND(COALESCE(AVG(s.current_order), 0)::numeric, 1) AS avg_step
                FROM funnel_chats fc
                JOIN chats ch ON ch.id = fc.chat_id
                LEFT JOIN chat_sessions s ON s.chat_id = ch.id AND LOWER(s.customer_email) IN (SELECT email FROM femails)
                GROUP BY ch.id, ch.name
            `, params);
            chat_progress = cp;
        } catch (e) { logger.warn('chat_progress falhou: ' + e.message); }

        // Leads recentes com status (colocou email / instalou / comprou)
        const { rows: leads } = await db.reportQuery(`
            SELECT v.customer_email AS email, v.ip, v.visited_at, v.converted_at,
                   EXISTS(SELECT 1 FROM user_access ua WHERE LOWER(ua.email) = LOWER(v.customer_email) AND ua.status = 'active' AND ua.granted_by = 'webhook') AS bought,
                   EXISTS(SELECT 1 FROM tracking_events te WHERE LOWER(te.customer_email) = LOWER(v.customer_email) AND te.event_type = 'pwa_app_installed') AS installed
            FROM funnel_visits v WHERE v.funnel_id = $1 ${dwhere} AND v.customer_email IS NOT NULL
            ORDER BY v.visited_at DESC LIMIT 60
        `, params);

        return res.json({ success: true, summary, daily, hourly, chat_progress, leads, from, to });
    } catch (err) {
        logger.error('Erro métricas funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// ETAPAS DO FUNÍL (sequência de eventos pós-login)
// =============================================================================

// GET /:id/steps — lista etapas do funíl
router.get('/:id/steps', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rows } = await db.query(`
            SELECT fs.*,
                   vc.model_name AS video_call_name,
                   p.name AS product_name,
                   ch.name AS chat_name
            FROM funnel_steps fs
            LEFT JOIN video_calls vc ON vc.id = fs.video_call_id
            LEFT JOIN products p ON p.id = fs.product_id
            LEFT JOIN chats ch ON ch.id = fs.chat_id
            WHERE fs.funnel_id = $1
            ORDER BY fs.step_order, fs.id
        `, [id]);
        return res.json({ success: true, steps: rows });
    } catch (err) {
        logger.error('Erro listando etapas:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// POST /:id/duplicate — duplica o funil INTEIRO (config + etapas), com slug
// novo ("-copia") e INATIVO (pra ajustar antes de pôr no ar). Métricas não vão.
router.post('/:id/duplicate', requireAdmin, async (req, res) => {
    const funnelId = parseInt(req.params.id, 10);
    if (!funnelId) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rows: [src] } = await db.query(`SELECT * FROM funnels WHERE id = $1`, [funnelId]);
        if (!src) return res.status(404).json({ success: false, error: 'Funil não encontrado' });
        // slug único: -copia, -copia2, -copia3...
        let slug = (src.slug + '-copia').slice(0, 80), n = 2;
        while ((await db.query(`SELECT 1 FROM funnels WHERE slug = $1`, [slug])).rows.length) {
            slug = (src.slug + '-copia' + n++).slice(0, 80);
        }
        // cópia genérica de colunas (sobrevive a colunas novas): objetos/arrays
        // são JSONB → stringify pro driver não virar array do Postgres
        const SKIP = new Set(['id', 'created_at', 'updated_at', 'slug', 'name', 'active']);
        const cols = Object.keys(src).filter(k => !SKIP.has(k));
        const vals = cols.map(k => {
            const v = src[k];
            return (v !== null && typeof v === 'object') ? JSON.stringify(v) : v;
        });
        // active COPIA do original: duplicar um funil ativo pra trocar de link
        // (caso real: conta de anúncio caiu) tem que nascer FUNCIONANDO — a
        // cópia inativa mandava o lead pra tela de login sem aviso nenhum.
        cols.push('slug', 'name', 'active');
        vals.push(slug, (src.name + ' (cópia)').slice(0, 120), src.active === true);
        const ph = cols.map((_, i) => '$' + (i + 1)).join(', ');
        const { rows: [copy] } = await db.query(
            `INSERT INTO funnels (${cols.join(', ')}) VALUES (${ph}) RETURNING *`, vals
        );
        // etapas
        const { rows: steps } = await db.query(
            `SELECT * FROM funnel_steps WHERE funnel_id = $1 ORDER BY step_order, id`, [funnelId]
        );
        for (const s of steps) {
            const sSkip = new Set(['id', 'created_at', 'updated_at', 'funnel_id']);
            const sCols = Object.keys(s).filter(k => !sSkip.has(k));
            const sVals = sCols.map(k => {
                const v = s[k];
                return (v !== null && typeof v === 'object') ? JSON.stringify(v) : v;
            });
            sCols.push('funnel_id'); sVals.push(copy.id);
            const sPh = sCols.map((_, i) => '$' + (i + 1)).join(', ');
            await db.query(`INSERT INTO funnel_steps (${sCols.join(', ')}) VALUES (${sPh})`, sVals);
        }
        logger.info(`Funil ${funnelId} duplicado → ${copy.id} (${slug}, ${steps.length} etapas)`);
        return res.json({ success: true, funnel: copy, steps_copied: steps.length });
    } catch (err) {
        logger.error('Erro duplicando funil:', err);
        return res.status(500).json({ success: false, error: err.message || 'Erro interno' });
    }
});

// POST /:id/steps — cria etapa
router.post('/:id/steps', requireAdmin, async (req, res) => {
    const funnelId = parseInt(req.params.id, 10);
    if (!funnelId) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { type, delay_seconds, video_call_id, product_id, chat_id, title, message, link_url, step_order, active } = req.body || {};
        // Tipos: 'notification' (banner in-app) · 'chat' (inicia conversa) ·
        // 'navigate'/'open_product' (leva pra algo) · 'wait' (só espera) ·
        // 'push' (web push do SERVIDOR) · 'video_call' ·
        // 'show_chat' (revela a conversa na lista, SEM mensagem/notificação) ·
        // 'wait_interaction' (fila pausa até o lead mandar a 1ª mensagem).
        const validTypes = ['video_call', 'notification', 'open_product', 'push', 'chat', 'navigate', 'wait', 'open_videos', 'show_chat', 'wait_interaction'];
        const t = validTypes.includes(type) ? type : 'notification';
        const delay = Math.max(0, parseInt(delay_seconds, 10) || 0);
        const vcId = video_call_id ? parseInt(video_call_id, 10) : null;
        const pId = product_id ? parseInt(product_id, 10) : null;
        const chId = chat_id ? parseInt(chat_id, 10) : null;
        const order = parseInt(step_order, 10) || 0;
        const { rows } = await db.query(`
            INSERT INTO funnel_steps (funnel_id, type, delay_seconds, video_call_id, product_id, chat_id, title, message, link_url, step_order, active)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *
        `, [funnelId, t, delay, vcId, pId, chId, (title||'').trim().slice(0,120) || null, (message||'').trim().slice(0,500) || null, (link_url||'').trim().slice(0,1000) || null, order, active !== false]);
        return res.json({ success: true, step: rows[0] });
    } catch (err) {
        logger.error('Erro criando etapa:', err);
        return res.status(500).json({ success: false, error: err.message || 'Erro interno' });
    }
});

// PUT /:id/steps/:stepId — edita etapa
router.put('/:id/steps/:stepId', requireAdmin, async (req, res) => {
    const stepId = parseInt(req.params.stepId, 10);
    if (!stepId) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { type, delay_seconds, video_call_id, product_id, chat_id, title, message, link_url, step_order, active } = req.body || {};
        const updates = []; const values = []; let p = 1;
        if (type !== undefined) {
            const valid = ['video_call', 'notification', 'open_product', 'push', 'chat', 'navigate', 'wait', 'open_videos', 'show_chat', 'wait_interaction'];
            updates.push(`type = $${p++}`); values.push(valid.includes(type) ? type : 'notification');
        }
        if (delay_seconds !== undefined) { updates.push(`delay_seconds = $${p++}`); values.push(Math.max(0, parseInt(delay_seconds, 10) || 0)); }
        if (video_call_id !== undefined) { updates.push(`video_call_id = $${p++}`); values.push(video_call_id ? parseInt(video_call_id, 10) : null); }
        if (product_id !== undefined) { updates.push(`product_id = $${p++}`); values.push(product_id ? parseInt(product_id, 10) : null); }
        if (chat_id !== undefined) { updates.push(`chat_id = $${p++}`); values.push(chat_id ? parseInt(chat_id, 10) : null); }
        if (title !== undefined) { updates.push(`title = $${p++}`); values.push((title || '').trim().slice(0, 120) || null); }
        if (message !== undefined) { updates.push(`message = $${p++}`); values.push((message || '').trim().slice(0, 500) || null); }
        if (link_url !== undefined) { updates.push(`link_url = $${p++}`); values.push((link_url || '').trim().slice(0, 1000) || null); }
        if (step_order !== undefined) { updates.push(`step_order = $${p++}`); values.push(parseInt(step_order, 10) || 0); }
        if (active !== undefined) { updates.push(`active = $${p++}`); values.push(!!active); }
        if (!updates.length) return res.status(400).json({ success: false, error: 'Nada pra atualizar' });
        values.push(stepId);
        const { rows } = await db.query(`UPDATE funnel_steps SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`, values);
        if (!rows.length) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, step: rows[0] });
    } catch (err) {
        logger.error('Erro atualizando etapa:', err);
        return res.status(500).json({ success: false, error: err.message || 'Erro interno' });
    }
});

// DELETE /:id/steps/:stepId
router.delete('/:id/steps/:stepId', requireAdmin, async (req, res) => {
    const stepId = parseInt(req.params.stepId, 10);
    if (!stepId) return res.status(400).json({ success: false, error: 'ID inválido' });
    try {
        const { rowCount } = await db.query(`DELETE FROM funnel_steps WHERE id = $1`, [stepId]);
        if (!rowCount) return res.status(404).json({ success: false, error: 'Não encontrado' });
        return res.json({ success: true, deleted: true });
    } catch (err) {
        logger.error('Erro deletando etapa:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


module.exports = router;
