/**
 * =============================================================================
 * routes/admin.js — Rotas do painel administrativo
 * =============================================================================
 *
 * Fase 0: apenas login funciona.
 * Fase 4: CRUD de produtos, gestão de acessos, estatísticas, etc.
 *
 * =============================================================================
 */

const express = require('express');
const router = express.Router();

const db = require('../db');
const { loginAdmin, requireAdmin } = require('../lib/auth');
const { adminLoginLimiter } = require('../lib/rate-limit');
const { logger } = require('../lib/logger');
const { getIp } = require('../lib/device-check');


/**
 * POST /api/admin/login
 * Autentica admin e retorna token JWT.
 */
router.post('/login', adminLoginLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    
    if (!username || !password) {
        return res.status(400).json({ 
            success: false, 
            error: 'Usuário e senha obrigatórios' 
        });
    }
    
    try {
        const result = await loginAdmin(username, password);
        
        if (!result.success) {
            return res.status(401).json(result);
        }
        
        // Salva IP do login
        await db.query(
            'UPDATE admins SET last_login_ip = $1 WHERE username = $2',
            [getIp(req), username]
        );
        
        // Define token em cookie httpOnly (mais seguro que localStorage)
        res.cookie('admin_token', result.token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 8 * 60 * 60 * 1000, // 8h
        });
        
        return res.json({
            success: true,
            token: result.token,
            message: 'Login realizado com sucesso',
        });
    } catch (err) {
        logger.error('Erro no login admin:', err);
        return res.status(500).json({ 
            success: false, 
            error: 'Erro interno' 
        });
    }
});


/**
 * POST /api/admin/logout
 * Limpa cookie de autenticação.
 */
router.post('/logout', (req, res) => {
    res.clearCookie('admin_token');
    return res.json({ success: true });
});


/**
 * GET /api/admin/me
 * Retorna dados do admin autenticado.
 */
router.get('/me', requireAdmin, async (req, res) => {
    try {
        const { rows } = await db.query(
            'SELECT id, username, last_login_at, created_at FROM admins WHERE id = $1',
            [req.admin.adminId]
        );
        
        if (!rows[0]) {
            return res.status(404).json({ success: false, error: 'Admin não encontrado' });
        }
        
        return res.json({ success: true, admin: rows[0] });
    } catch (err) {
        logger.error('Erro em /me:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


/**
 * GET /api/admin/dashboard
 * Retorna estatísticas gerais (placeholder na Fase 0, expandido na Fase 4).
 */
router.get('/dashboard', requireAdmin, async (req, res) => {
    try {
        // Busca em paralelo
        const [
            countsResult,
            salesByDayResult,
            recentWebhooksResult,
            settingsResult,
        ] = await Promise.all([
            // Counts gerais
            db.query(`
                SELECT
                    (SELECT COUNT(*)::int FROM products WHERE is_active = true) as products,
                    (SELECT COUNT(*)::int FROM customers) as customers,
                    (SELECT COUNT(*)::int FROM user_access WHERE status = 'active') as active_access,
                    (SELECT COUNT(*)::int FROM webhook_logs WHERE received_at > NOW() - INTERVAL '24 hours') as webhooks_24h,
                    -- "Vendas" = só evento de venda APROVADA (Kirvano manda 'SALE_APPROVED',
                    -- PerfectPay manda 'approved'). Antes contava QUALQUER webhook processado:
                    -- reembolso, chargeback e Pix pendente inflavam o número.
                    (SELECT COUNT(*)::int FROM webhook_logs WHERE received_at > NOW() - INTERVAL '24 hours' AND processed = true AND UPPER(COALESCE(event_type,'')) LIKE '%APPROVED%') as sales_24h,
                    (SELECT COUNT(*)::int FROM webhook_logs WHERE received_at > NOW() - INTERVAL '7 days' AND processed = true AND UPPER(COALESCE(event_type,'')) LIKE '%APPROVED%') as sales_7d,
                    (SELECT COUNT(*)::int FROM webhook_logs WHERE received_at > NOW() - INTERVAL '30 days' AND processed = true AND UPPER(COALESCE(event_type,'')) LIKE '%APPROVED%') as sales_30d
            `),
            // Vendas por dia (últimos 30 dias) — pra gráfico. Dia em fuso
            // BRASÍLIA (DATE puro cortava em UTC: venda de 22h caía no dia
            // seguinte só neste gráfico, divergindo do resto do painel)
            db.query(`
                SELECT
                    (received_at AT TIME ZONE 'America/Sao_Paulo')::date as day,
                    COUNT(*)::int as count
                FROM webhook_logs
                WHERE received_at > NOW() - INTERVAL '30 days' AND processed = true
                  AND UPPER(COALESCE(event_type,'')) LIKE '%APPROVED%'
                GROUP BY day
                ORDER BY day ASC
            `),
            // Últimos 5 webhooks (atividade recente)
            db.query(`
                SELECT
                    id, gateway, event_type, customer_email, sale_id,
                    processed, processing_error, received_at
                FROM webhook_logs
                ORDER BY received_at DESC
                LIMIT 5
            `),
            // Configurações
            db.query(`
                SELECT key, value FROM system_settings
                WHERE key IN ('active_gateway', 'kirvano_webhook_secret_set', 'perfectpay_webhook_secret_set')
            `),
        ]);
        
        const counts = countsResult.rows[0];
        const settings = {};
        for (const row of settingsResult.rows) {
            // value é JSONB - já vem decodificado pelo pg
            settings[row.key] = row.value;
        }
        
        return res.json({
            success: true,
            stats: {
                products: counts.products,
                customers: counts.customers,
                active_access: counts.active_access,
                webhooks_24h: counts.webhooks_24h,
                sales_24h: counts.sales_24h,
                sales_7d: counts.sales_7d,
                sales_30d: counts.sales_30d,
                active_gateway: settings.active_gateway || 'kirvano',
                kirvano_secret_set: settings.kirvano_webhook_secret_set === true,
                perfectpay_secret_set: settings.perfectpay_webhook_secret_set === true,
            },
            sales_by_day: salesByDayResult.rows,
            recent_activity: recentWebhooksResult.rows,
        });
    } catch (err) {
        logger.error('Erro no dashboard:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


/**
 * GET /api/admin/results?days=N — funil diário simples (fuso Brasília):
 * acessos (session_start) → e-mails novos (customers) → instalou o app
 * (session_start com standalone, marcado pelo app) → vendas/faturamento
 * (user_access por venda única) + produtos mais vendidos do período.
 */
router.get('/results', requireAdmin, async (req, res) => {
    try {
        const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 7));
        const TZ = 'America/Sao_Paulo';
        const since = `NOW() - INTERVAL '${days + 1} days'`; // 1 dia de folga pro fuso

        const [acc, emails, installs, sales, topProds, installsTotal] = await Promise.all([
            // acessos = aberturas do app (1 session_start por abertura)
            db.query(`
                SELECT (created_at AT TIME ZONE '${TZ}')::date AS day, COUNT(*)::int AS n
                FROM tracking_events
                WHERE event_type = 'session_start' AND created_at > ${since}
                GROUP BY 1`),
            // e-mails capturados = clientes NOVOS no dia
            db.query(`
                SELECT (created_at AT TIME ZONE '${TZ}')::date AS day, COUNT(*)::int AS n
                FROM customers WHERE created_at > ${since}
                GROUP BY 1`),
            // instalou o app = pessoas DISTINTAS abrindo em modo instalado (PWA)
            db.query(`
                SELECT (created_at AT TIME ZONE '${TZ}')::date AS day,
                       COUNT(DISTINCT COALESCE(LOWER(customer_email), metadata->>'vid'))::int AS n
                FROM tracking_events
                WHERE event_type = 'session_start' AND metadata->>'standalone' = 'true'
                  AND created_at > ${since}
                GROUP BY 1`),
            // vendas por VENDA única (order bump não conta 2x) + faturamento
            db.query(`
                SELECT (t.granted_at AT TIME ZONE '${TZ}')::date AS day,
                       COUNT(*)::int AS n,
                       COALESCE(SUM(t.sale_amount), 0)::float AS revenue
                FROM (
                    SELECT DISTINCT ON (gateway, sale_id) gateway, sale_id, granted_at, sale_amount
                    FROM user_access
                    WHERE granted_by = 'webhook' AND sale_id IS NOT NULL AND granted_at > ${since}
                    ORDER BY gateway, sale_id, granted_at
                ) t
                GROUP BY 1`),
            // produtos mais vendidos do período — MESMOS dias-calendário
            // (Brasília) da série, não janela rolante de NOW()
            db.query(`
                SELECT p.name, COUNT(*)::int AS n, COALESCE(SUM((CASE WHEN ua.metadata ? 'item_amount' AND ua.sale_amount > 0 THEN ua.net_amount * (ua.metadata->>'item_amount')::numeric / ua.sale_amount ELSE ua.net_amount END)), 0)::float AS net
                FROM user_access ua
                JOIN products p ON p.id = ua.product_id
                WHERE ua.granted_by = 'webhook'
                  AND (ua.granted_at AT TIME ZONE '${TZ}')::date > ((NOW() AT TIME ZONE '${TZ}')::date - ${days})
                GROUP BY p.name ORDER BY n DESC, net DESC LIMIT 8`),
            // total de pessoas DISTINTAS no período inteiro — somar os dias
            // contava a mesma pessoa 1x POR DIA que ela abriu o app
            db.query(`
                SELECT COUNT(DISTINCT COALESCE(LOWER(customer_email), metadata->>'vid'))::int AS n
                FROM tracking_events
                WHERE event_type = 'session_start' AND metadata->>'standalone' = 'true'
                  AND (created_at AT TIME ZONE '${TZ}')::date > ((NOW() AT TIME ZONE '${TZ}')::date - ${days})`),
        ]);

        // monta a série contínua de dias (Brasília), do mais antigo pro hoje
        const map = {};
        const put = (rows, key, field = 'n') => rows.forEach(r => {
            const d = r.day.toISOString().slice(0, 10);
            (map[d] = map[d] || {})[key] = r[field];
        });
        put(acc.rows, 'accesses'); put(emails.rows, 'emails'); put(installs.rows, 'installs');
        put(sales.rows, 'sales'); put(sales.rows, 'revenue', 'revenue');

        const { rows: [{ today }] } = await db.query(`SELECT (NOW() AT TIME ZONE '${TZ}')::date::text AS today`);
        const series = [];
        const t = new Date(today + 'T12:00:00Z');
        for (let i = days - 1; i >= 0; i--) {
            const d = new Date(t.getTime() - i * 86400000).toISOString().slice(0, 10);
            const row = map[d] || {};
            series.push({
                day: d,
                accesses: row.accesses || 0,
                emails: row.emails || 0,
                installs: row.installs || 0,
                sales: row.sales || 0,
                revenue: row.revenue || 0,
            });
        }
        const totals = series.reduce((a, r) => ({
            accesses: a.accesses + r.accesses, emails: a.emails + r.emails,
            installs: a.installs + r.installs, sales: a.sales + r.sales,
            revenue: a.revenue + r.revenue,
        }), { accesses: 0, emails: 0, installs: 0, sales: 0, revenue: 0 });
        // "instalou o app" no card = pessoas únicas no PERÍODO (a série por
        // dia continua distinta POR DIA, mas o total não soma repetidos)
        totals.installs = installsTotal.rows[0] ? installsTotal.rows[0].n : totals.installs;

        return res.json({ success: true, days, series, totals, top_products: topProds.rows, today: series[series.length - 1] || null });
    } catch (err) {
        logger.error('Erro em /results:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// ============================================================================
// SETTINGS — Gateway config + webhook secrets
// ============================================================================

// Pega config do gateway/secrets (só info, não retorna secrets em texto)
router.get('/settings/gateways', requireAdmin, async (req, res) => {
    try {
        const { rows } = await db.query(`
            SELECT key, value, updated_at FROM system_settings
            WHERE key IN ('active_gateway', 'kirvano_webhook_secret_set', 'perfectpay_webhook_secret_set')
        `);
        
        const settings = {};
        for (const row of rows) {
            settings[row.key] = {
                value: row.value,
                updated_at: row.updated_at,
            };
        }
        
        return res.json({
            success: true,
            active_gateway: settings.active_gateway?.value || 'kirvano',
            kirvano_secret_set: settings.kirvano_webhook_secret_set?.value === true,
            kirvano_updated_at: settings.kirvano_webhook_secret_set?.updated_at,
            perfectpay_secret_set: settings.perfectpay_webhook_secret_set?.value === true,
            perfectpay_updated_at: settings.perfectpay_webhook_secret_set?.updated_at,
        });
    } catch (err) {
        logger.error('Erro lendo settings:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// Salva secret de gateway
router.post('/settings/gateways/secret', requireAdmin, async (req, res) => {
    try {
        const { gateway, secret } = req.body || {};
        
        if (gateway !== 'kirvano' && gateway !== 'perfectpay') {
            return res.status(400).json({ success: false, error: 'Gateway inválido' });
        }
        
        if (!secret || typeof secret !== 'string' || secret.trim().length < 8) {
            return res.status(400).json({ success: false, error: 'Secret muito curto (mín 8 caracteres)' });
        }
        
        const trimmedSecret = secret.trim();
        const secretKey = `${gateway}_webhook_secret`;
        const flagKey = `${gateway}_webhook_secret_set`;
        
        // Salva o secret real
        await db.query(`
            INSERT INTO system_settings (key, value, description, updated_by, updated_at)
            VALUES ($1, $2::jsonb, $3, $4, NOW())
            ON CONFLICT (key) DO UPDATE SET
                value = EXCLUDED.value,
                updated_by = EXCLUDED.updated_by,
                updated_at = NOW()
        `, [
            secretKey,
            JSON.stringify(trimmedSecret),
            `Secret do webhook ${gateway}`,
            req.admin?.username || 'admin',
        ]);
        
        // Salva flag indicando que está configurado (sem expor o valor)
        await db.query(`
            INSERT INTO system_settings (key, value, description, updated_by, updated_at)
            VALUES ($1, 'true'::jsonb, $2, $3, NOW())
            ON CONFLICT (key) DO UPDATE SET
                value = 'true'::jsonb,
                updated_by = EXCLUDED.updated_by,
                updated_at = NOW()
        `, [
            flagKey,
            `Flag indicando que ${gateway} secret está configurado`,
            req.admin?.username || 'admin',
        ]);
        
        // Invalida cache do helper de gateway-secrets pra próximo webhook
        try {
            const { invalidateCache } = require('../lib/gateway-secrets');
            invalidateCache();
        } catch (e) { /* ignora */ }
        
        return res.json({ success: true, message: `Secret do ${gateway} salvo com sucesso` });
    } catch (err) {
        logger.error('Erro salvando gateway secret:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// Trava de reembolso: listas, liga/desliga, desbloquear
router.get('/refund-guard', requireAdmin, async (req, res) => {
    try { return res.json({ success: true, ...(await require('../lib/refund-guard').overview()) }); }
    catch (err) { logger.error('refund-guard:', err); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.put('/refund-guard', requireAdmin, async (req, res) => {
    try { return res.json({ success: true, config: await require('../lib/refund-guard').saveConfig(req.body || {}, req.admin?.username) }); }
    catch (err) { logger.error('refund-guard save:', err); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.post('/refund-guard/unblock', requireAdmin, async (req, res) => {
    try { return res.json({ success: true, ...(await require('../lib/refund-guard').unblock((req.body || {}).email, req.admin?.username)) }); }
    catch (err) { logger.error('refund-guard unblock:', err); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.post('/refund-guard/block', requireAdmin, async (req, res) => {
    try {
        const email = String((req.body || {}).email || '').toLowerCase().trim();
        if (!email.includes('@')) return res.status(400).json({ success: false, error: 'E-mail inválido' });
        const { rows: [c] } = await db.query(`SELECT document FROM customers WHERE LOWER(email) = $1`, [email]);
        await require('../lib/refund-guard').block(email, c && c.document, 'Bloqueado pelo painel', req.admin?.username || 'admin');
        return res.json({ success: true });
    } catch (err) { logger.error('refund-guard block:', err); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});

// PIXEL POR BM (11/12): ligação com o Argos + token de cada pixel.
// Os tokens NUNCA voltam pro painel (só "salvo").
router.get('/settings/bm-pixels', requireAdmin, async (req, res) => {
    try {
        const mp = require('../lib/meta-pixel');
        const cfg = await mp.loadBmConfig();
        let map = null, err = null;
        try { map = await mp.getPixelMap(req.query.fresh === '1'); } catch (e) { err = e.message; }
        // resumo de hoje (Brasília): pra onde foi cada evento (tabela capi_sends, 14/12)
        const { rows: today } = await db.query(
            `SELECT event, how, COALESCE(bm, '-') AS bm, COALESCE(pixel, '-') AS pixel, COUNT(*)::int AS n,
                    COUNT(*) FILTER (WHERE ok)::int AS ok, COUNT(*) FILTER (WHERE has_fbc)::int AS fbc
               FROM capi_sends WHERE at >= ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'
              GROUP BY 1,2,3,4 ORDER BY 1, 5 DESC`).catch(() => ({ rows: [] }));
        const bms = (map && map.bms || []).map(b => ({
            id: b.id, name: b.name, chosen: String(cfg.choice[b.id] || (b.pixels[0] && b.pixels[0].id) || ''),
            campaigns: Object.values(map.campaigns).filter(x => x === b.id).length,
            pixels: (b.pixels || []).map(p => ({ id: p.id, name: p.name, token_set: !!cfg.tokens[p.id] })),
        }));
        return res.json({ success: true, argos_url: cfg.argos_url, argos_key_set: !!cfg.argos_key,
            default_pixel_id: cfg.default_pixel_id, connected: !!map, error: err, bms,
            outside: cfg.outside.map(o => ({ name: o.name, pixel_id: o.pixel_id, campaigns: o.campaigns, token_set: !!cfg.tokens[o.pixel_id] })),
            extra_tokens: Object.keys(cfg.tokens), recent: mp.recentSends(), today });
    } catch (e) { logger.error('bm-pixels get:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.post('/settings/bm-pixels/test', requireAdmin, async (req, res) => {
    try { return res.json({ success: true, ...(await require('../lib/meta-pixel').argosPixelTest()) }); }
    catch (e) { return res.json({ success: false, error: e.message }); }
});
router.post('/settings/bm-pixels/test-outside', requireAdmin, async (req, res) => {
    try { return res.json({ success: true, ...(await require('../lib/meta-pixel').outsidePixelTest(String((req.body || {}).pixel_id || '').replace(/\D/g, ''))) }); }
    catch (e) { logger.error('bm-pixels test-outside:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.put('/settings/bm-pixels', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const mp = require('../lib/meta-pixel');
        const cur = await mp.loadBmConfig();
        const next = { argos_url: cur.argos_url, argos_key: cur.argos_key, tokens: { ...cur.tokens }, default_pixel_id: cur.default_pixel_id, choice: { ...cur.choice }, outside: cur.outside };
        for (const [bid, pid] of Object.entries(b.choice || {})) {
            const k = String(parseInt(bid, 10)); const v = String(pid).replace(/\D/g, '').slice(0, 32);
            if (k !== 'NaN' && v) next.choice[k] = v;
        }
        if (typeof b.argos_url === 'string') {
            const u = b.argos_url.trim().replace(/\/+$/, '');
            if (u && !/^https?:\/\/[^\s]+$/.test(u)) return res.status(400).json({ success: false, error: 'Endereço do Argos inválido' });
            next.argos_url = u;
        }
        if (typeof b.argos_key === 'string' && b.argos_key.trim()) next.argos_key = b.argos_key.trim().slice(0, 300);
        if (typeof b.default_pixel_id === 'string') next.default_pixel_id = b.default_pixel_id.replace(/\D/g, '').slice(0, 32);
        for (const [id, t] of Object.entries(b.tokens || {})) {
            const pid = String(id).replace(/\D/g, '').slice(0, 32);
            if (!pid) continue;
            if (t === null) delete next.tokens[pid];
            else if (typeof t === 'string' && t.trim()) {
                if (!/^[A-Za-z0-9_-]{30,600}$/.test(t.trim())) return res.status(400).json({ success: false, error: 'Token do pixel ' + pid + ' parece errado' });
                next.tokens[pid] = t.trim();
            }
        }
        // campanhas de fora: a lista inteira vem do painel (aba antiga não manda = fica como está)
        if (Array.isArray(b.outside)) {
            const list = [], seen = new Set();
            for (const o of b.outside.slice(0, 20)) {
                const pid = String((o && o.pixel_id) || '').replace(/\D/g, '').slice(0, 32);
                const camps = [...new Set((Array.isArray(o && o.campaigns) ? o.campaigns : String((o && o.campaigns) || '').split(/[\s,;]+/))
                    .map(c => String(c).replace(/\D/g, '')).filter(c => c.length >= 8 && c.length <= 30))].slice(0, 50);
                if (!pid && !camps.length) continue;
                const name = String((o && o.name) || '').trim().slice(0, 60) || 'Campanha de fora';
                if (!pid || !camps.length) return res.status(400).json({ success: false, error: name + ': preencha o pixel e o código da campanha' });
                const dup = camps.find(c => seen.has(c));
                if (dup) return res.status(400).json({ success: false, error: 'A campanha ' + dup + ' está em duas linhas' });
                camps.forEach(c => seen.add(c));
                if (!next.tokens[pid]) return res.status(400).json({ success: false, error: name + ': cole o token do pixel' });
                list.push({ name, pixel_id: pid, campaigns: camps });
            }
            // tirou a linha → apaga o token dela. MENOS se o pixel também é de uma BM (o token colado lá continua valendo);
            // sem o mapa do Argos não dá pra saber → não apaga (token sobrando não é usado por ninguém)
            const map = await mp.getPixelMap().catch(() => null);
            const bmPx = new Set(); ((map && map.bms) || []).forEach(bm => (bm.pixels || []).forEach(p => bmPx.add(String(p.id))));
            for (const o of cur.outside) if (map && !bmPx.has(String(o.pixel_id)) && !list.some(l => l.pixel_id === o.pixel_id)) delete next.tokens[o.pixel_id];
            next.outside = list;
        }
        await db.query(
            `INSERT INTO system_settings (key, value, description, updated_by, updated_at)
             VALUES ('meta_bm_pixels', $1::jsonb, 'Pixel por BM (Argos + tokens CAPI)', $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [JSON.stringify(next), req.admin?.username || 'admin']);
        mp.invalidateBmConfig();
        return res.json({ success: true });
    } catch (e) { logger.error('bm-pixels put:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});

// PÁGINA DO PIX em domínio de pagamento (15/12): chave, domínio, alcance + contadores 24h
router.get('/settings/pay-page', requireAdmin, async (req, res) => {
    try {
        const pp = require('../lib/pay-page');
        pp.invalidate();
        const cfg = await pp.loadCfg();
        return res.json({ success: true, on: cfg.on, host: cfg.host, pct: cfg.pct, stats: await pp.stats().catch(() => null) });
    } catch (e) { logger.error('pay-page get:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.put('/settings/pay-page', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const pp = require('../lib/pay-page');
        const host = pp.cleanHost(b.host);
        if (host && !/^[a-z0-9.-]+(:\d+)?$/.test(host)) return res.status(400).json({ success: false, error: 'Domínio inválido' });
        if (host && host === String(req.get('host') || '').toLowerCase()) return res.status(400).json({ success: false, error: 'O domínio de pagamento não pode ser o do app' });
        if (b.on === true && !host) return res.status(400).json({ success: false, error: 'Preencha o domínio antes de ligar' });
        const pct = Math.max(0, Math.min(100, parseInt(b.pct, 10) >= 0 ? parseInt(b.pct, 10) : 100));
        await db.query(
            `INSERT INTO system_settings (key, value, description, updated_by, updated_at)
             VALUES ('pay_page', $1::jsonb, 'Página do Pix em domínio de pagamento', $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [JSON.stringify({ on: b.on === true, host, pct }), req.admin?.username || 'admin']);
        pp.invalidate();
        return res.json({ success: true });
    } catch (e) { logger.error('pay-page put:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});

// Checkout no app (Pix Stripe por categoria + caixinhas + teste A/B)
router.get('/settings/app-checkout', requireAdmin, async (req, res) => {
    try {
        const ck = require('../lib/app-checkout');
        const { rows: offers } = await db.query(
            `SELECT po.id, po.offer_name, po.duration_days, p.id AS product_id, p.name AS product_name
               FROM product_offers po JOIN products p ON p.id = po.product_id
              WHERE COALESCE(po.is_active,true) = true AND COALESCE(p.is_active,true) = true AND po.gateway = 'kirvano'
              ORDER BY p.name, po.id`);
        return res.json({ success: true, config: await ck.getConfig(), cats: ck.CATS, offers,
                          pix_key_set: !!(await require('../lib/stripe-pix').getKey()) });
    } catch (e) { logger.error('app-checkout get:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.put('/settings/app-checkout', requireAdmin, async (req, res) => {
    try {
        const config = await require('../lib/app-checkout').saveConfig(req.body || {}, req.admin?.username);
        return res.json({ success: true, config });
    } catch (e) { logger.error('app-checkout put:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
// PIX POR PESSOA (14/12): quantos Pix cada e-mail gerou no dia e quantos desses pagaram (alguma venda paga no dia)
router.get('/settings/app-checkout/pix-people', requireAdmin, async (req, res) => {
    try {
        const re = /^\d{4}-\d{2}-\d{2}$/;
        const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
        const from = re.test(req.query.from || '') ? req.query.from : today, to = re.test(req.query.to || '') ? req.query.to : today;
        const { rows } = await db.reportQuery(
            `WITH p AS (
                SELECT LOWER(n.customer_email) AS email, ((n.created_at AT TIME ZONE 'America/Sao_Paulo')::date) AS d,
                       COUNT(*)::int AS pix,
                       COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM processed_sales ps WHERE ps.gateway = 'stripe' AND ps.sale_id = n.sale_id AND ps.done = true))::int AS paid
                  FROM pix_pending_notices n
                 WHERE n.gateway = 'stripe' AND n.customer_email IS NOT NULL
                   AND n.created_at >= ($1::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'
                   AND n.created_at < (($2::date + 1))::timestamp AT TIME ZONE 'America/Sao_Paulo'
                 GROUP BY 1, 2)
             SELECT CASE WHEN pix = 1 THEN '1' WHEN pix = 2 THEN '2' WHEN pix = 3 THEN '3' WHEN pix <= 5 THEN '4-5' ELSE '6+' END AS faixa,
                    COUNT(*)::int AS pessoas, SUM(pix)::int AS pix, COUNT(*) FILTER (WHERE paid > 0)::int AS pagaram, SUM(paid)::int AS pix_pagos
               FROM p GROUP BY 1 ORDER BY MIN(pix)`, [from, to]);
        return res.json({ success: true, from, to, rows });
    } catch (e) { logger.error('pix-people:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});
router.get('/settings/app-checkout/report', requireAdmin, async (req, res) => {
    try {
        const re = /^\d{4}-\d{2}-\d{2}$/;
        const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
        const to = re.test(req.query.to || '') ? req.query.to : today;
        const from = re.test(req.query.from || '') ? req.query.from : new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10);
        const ck = require('../lib/app-checkout');
        const [rows, bumps, copy] = await Promise.all([ck.report(from, to), ck.bumpReport(from, to).catch(() => []), ck.copyReport(from, to).catch(() => [])]);
        return res.json({ success: true, from, to, rows, bumps, copy });
    } catch (e) { logger.error('app-checkout report:', e); return res.status(500).json({ success: false, error: 'Erro interno' }); }
});

// Stripe: chave do webhook + pares de link + divisão de vendas
router.get('/settings/stripe', requireAdmin, async (req, res) => {
    try {
        const split = require('../lib/gateway-split');
        const { getSecret } = require('../lib/gateway-secrets');
        return res.json({ success: true, config: await split.getConfig(), secret_set: !!(await getSecret('stripe')),
                          pix_key_set: !!(await require('../lib/stripe-pix').getKey()) });
    } catch (err) {
        logger.error('Erro lendo config Stripe:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

router.put('/settings/stripe', requireAdmin, async (req, res) => {
    try {
        const { saveConfig } = require('../lib/gateway-split');
        const { invalidateCache } = require('../lib/gateway-secrets');
        const secret = String((req.body || {}).secret || '').trim();
        if (secret) {
            if (!/^whsec_/.test(secret)) return res.status(400).json({ success: false, error: 'A chave do webhook começa com whsec_' });
            await db.query(
                `INSERT INTO system_settings (key, value, description, updated_by, updated_at)
                 VALUES ('stripe_webhook_secret', $1::jsonb, 'Chave do webhook da Stripe', $2, NOW())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
                [JSON.stringify(secret), req.admin?.username || 'admin']);
            invalidateCache();
        }
        const pixKey = String((req.body || {}).pix_key || '').trim();
        if (pixKey) {
            if (!/^(rk|sk)_(live|test)_[A-Za-z0-9]+$/.test(pixKey)) return res.status(400).json({ success: false, error: 'A chave do Pix começa com rk_live_' });
            await require('../lib/stripe-pix').saveKey(pixKey, req.admin?.username);
        }
        const config = await saveConfig(req.body.config, req.admin?.username);
        return res.json({ success: true, config });
    } catch (err) {
        logger.error('Erro salvando config Stripe:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// Define gateway ativo (qual aparece no botão "Comprar" do app)
router.post('/settings/gateways/active', requireAdmin, async (req, res) => {
    try {
        const { gateway } = req.body || {};
        if (gateway !== 'kirvano' && gateway !== 'perfectpay') {
            return res.status(400).json({ success: false, error: 'Gateway inválido' });
        }
        
        await db.query(`
            INSERT INTO system_settings (key, value, description, updated_by, updated_at)
            VALUES ('active_gateway', $1::jsonb, $2, $3, NOW())
            ON CONFLICT (key) DO UPDATE SET
                value = EXCLUDED.value,
                updated_by = EXCLUDED.updated_by,
                updated_at = NOW()
        `, [
            JSON.stringify(gateway),
            'Gateway ativo para os botões de compra',
            req.admin?.username || 'admin',
        ]);
        
        // Invalida cache
        try {
            const { invalidateCache } = require('../lib/gateway-secrets');
            invalidateCache();
        } catch (e) { /* ignora */ }
        
        return res.json({ success: true, active_gateway: gateway });
    } catch (err) {
        logger.error('Erro setando gateway ativo:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


module.exports = router;
