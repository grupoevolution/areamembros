/**
 * =============================================================================
 * lib/meta-pixel.js — Pixel do Facebook (Meta) + API de Conversões (CAPI)
 * =============================================================================
 *
 * FASE 1 (jul/2026): o Meta passa a enxergar o funil INTEIRO, não só o
 * checkout da Kirvano.
 *
 *   - Navegador (fbq): PageView / ViewContent / Lead — o app e a pressel
 *     disparam com um event_id gerado no cliente.
 *   - Servidor (CAPI): espelha os MESMOS eventos com o MESMO event_id →
 *     o Meta deduplica (fica 1 evento só, com os dados mais ricos dos dois).
 *     É o padrão recomendado: o lado servidor recupera o que iOS/bloqueador
 *     mata no navegador.
 *   - Purchase fica FORA por enquanto (é do Pixel da Kirvano no checkout —
 *     mandar em dobro sem o mesmo event_id contaria venda 2x). Fase 2.
 *
 * Config no painel (gamification_config → key 'meta_pixel'):
 *   { enabled, pixel_id, capi_token, test_event_code,
 *     ev_pageview, ev_viewcontent, ev_lead }
 *
 * Dados pessoais (e-mail etc.) SEMPRE hasheados em SHA-256 antes de sair,
 * como o Meta exige.
 * =============================================================================
 */

const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');

const GRAPH_VERSION = 'v21.0';

// cache curto da config (o painel salva pouco; 60s evita query por evento)
let _cfg = { at: 0, val: null };
async function loadMetaConfig() {
    if (_cfg.val && Date.now() - _cfg.at < 60000) return _cfg.val;
    let cfg = {
        enabled: false, pixel_id: '', capi_token: '', test_event_code: '',
        ev_pageview: true, ev_viewcontent: true, ev_lead: true,
    };
    try {
        const { rows } = await db.query(`SELECT value FROM gamification_config WHERE key = 'meta_pixel'`);
        const v = rows[0]?.value || {};
        cfg = {
            enabled: v.enabled === true,
            pixel_id: String(v.pixel_id || '').replace(/\D/g, '').slice(0, 32),
            capi_token: typeof v.capi_token === 'string' ? v.capi_token.trim() : '',
            test_event_code: typeof v.test_event_code === 'string' ? v.test_event_code.trim().slice(0, 40) : '',
            ev_pageview: v.ev_pageview !== false,
            ev_viewcontent: v.ev_viewcontent !== false,
            ev_lead: v.ev_lead !== false,
        };
    } catch (_) {}
    _cfg = { at: Date.now(), val: cfg };
    return cfg;
}
function invalidateMetaConfig() { _cfg = { at: 0, val: null }; }

// A parte PÚBLICA da config (vai pro app/pressel — pixel_id não é segredo,
// aparece no HTML de qualquer site com pixel; o token NUNCA sai daqui).
async function publicMetaConfig() {
    const c = await loadMetaConfig();
    if (!c.enabled || !c.pixel_id) return null;
    return {
        pixel_id: c.pixel_id,
        ev_pageview: c.ev_pageview,
        ev_viewcontent: c.ev_viewcontent,
        ev_lead: c.ev_lead,
    };
}

// SHA-256 com a normalização que o Meta pede (minúsculo, sem espaços)
function sha256(v) {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return null;
    return crypto.createHash('sha256').update(s).digest('hex');
}
// telefone: só dígitos, com DDI (Brasil: prefixa 55 se faltar)
function sha256Phone(v) {
    let d = String(v || '').replace(/\D/g, '');
    if (!d) return null;
    if (d.length <= 11 && !d.startsWith('55')) d = '55' + d;
    return crypto.createHash('sha256').update(d).digest('hex');
}

/**
 * Monta o user_data do CAPI a partir do que temos do lead.
 * Quanto mais chaves, melhor o Event Match Quality (meta: nota 8+).
 */
function buildUserData({ email, phone, firstName, ip, userAgent, fbp, fbc, externalId } = {}) {
    const ud = {};
    const em = sha256(email); if (em) ud.em = [em];
    const ph = sha256Phone(phone); if (ph) ud.ph = [ph];
    const fn = sha256(String(firstName || '').split(/\s+/)[0]); if (fn) ud.fn = [fn];
    const ei = sha256(externalId); if (ei) ud.external_id = [ei];
    if (ip) ud.client_ip_address = String(ip).slice(0, 64);
    if (userAgent) ud.client_user_agent = String(userAgent).slice(0, 512);
    if (fbp && /^fb\.\d\.\d+\.[\w-]+$/.test(String(fbp))) ud.fbp = String(fbp).slice(0, 128);
    if (fbc && /^fb\.\d\.\d+\./.test(String(fbc))) ud.fbc = String(fbc).slice(0, 512);
    return ud;
}

// fbc reconstruído do fbclid cru (quando o cookie ainda não existia na hora
// do clique — formato oficial: fb.1.<timestamp ms>.<fbclid>)
function fbcFromFbclid(fbclid, atMs) {
    const f = String(fbclid || '').trim();
    if (!f || f.length > 400) return null;
    return `fb.1.${atMs || Date.now()}.${f}`;
}

/**
 * Envia eventos pro CAPI. Nunca lança erro (venda/navegação do lead JAMAIS
 * pode depender do Meta responder) — falha vira warn no log.
 * events: [{ event_name, event_id, event_time?, event_source_url, user_data, custom_data? }]
 */
async function sendCapiEvents(events, target) {
    const base = await loadMetaConfig();
    const cfg = target ? { ...base, pixel_id: target.pixel_id, capi_token: target.token } : base;
    if (!target && !cfg.enabled) return false;
    if (!cfg.pixel_id || !events?.length) return false;
    if (!cfg.capi_token && !(target && target.via === 'argos')) return false;
    const body = {
        data: events.map(e => ({
            event_name: e.event_name,
            event_time: e.event_time || Math.floor(Date.now() / 1000),
            event_id: e.event_id || undefined,
            action_source: 'website',
            event_source_url: e.event_source_url || undefined,
            user_data: e.user_data || {},
            custom_data: e.custom_data || undefined,
        })),
    };
    if (cfg.test_event_code) body.test_event_code = cfg.test_event_code;
    if (target && target.via === 'argos') return sendViaArgos(target, body);
    try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 6000);
        const resp = await fetch(
            `https://graph.facebook.com/${GRAPH_VERSION}/${cfg.pixel_id}/events?access_token=${encodeURIComponent(cfg.capi_token)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: ctl.signal,
            }
        );
        clearTimeout(t);
        if (!resp.ok) {
            const txt = await resp.text().catch(() => '');
            logger.warn(`[meta-capi] Meta respondeu ${resp.status}: ${txt.slice(0, 300)}`);
            return false;
        }
        return true;
    } catch (err) {
        logger.warn('[meta-capi] envio falhou: ' + (err && err.message));
        return false;
    }
}

/**
 * Guarda/atualiza a ATRIBUIÇÃO do visitante (fbclid/fbp/fbc/UTMs) — o elo
 * entre o clique do anúncio e tudo que o lead fizer depois (inclusive a
 * Purchase da Fase 2). Última entrada com fbclid vence (clique mais recente).
 */
async function upsertAttribution({ visitorId, email, fbclid, fbp, fbc, utm, funnelSlug, ip, userAgent }) {
    const vid = String(visitorId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || null;
    const em = email ? String(email).toLowerCase().trim().slice(0, 255) : null;
    if (!vid && !em) return;
    const u = utm || {};
    const clean = (x, n) => { const s = String(x || '').trim().slice(0, n); return s || null; };
    try {
        const { rowCount } = await db.query(
            `UPDATE ad_attributions SET
                email       = COALESCE($2, email),
                fbclid      = COALESCE($3, fbclid),
                fbc         = COALESCE($4, fbc),
                fbp         = COALESCE($5, fbp),
                utm_source  = COALESCE($6, utm_source),
                utm_medium  = COALESCE($7, utm_medium),
                utm_campaign= COALESCE($8, utm_campaign),
                utm_content = COALESCE($9, utm_content),
                utm_term    = COALESCE($10, utm_term),
                funnel_slug = COALESCE($11, funnel_slug),
                ip          = COALESCE($12, ip),
                user_agent  = COALESCE($13, user_agent),
                updated_at  = NOW()
              WHERE ($1::text IS NOT NULL AND visitor_id = $1)
                 OR ($1::text IS NULL AND $2::text IS NOT NULL AND LOWER(email) = LOWER($2))`,
            [vid, em,
             clean(fbclid, 400), clean(fbc, 500), clean(fbp, 128),
             clean(u.source, 120), clean(u.medium, 120), clean(u.campaign, 200),
             clean(u.content, 200), clean(u.term, 200),
             clean(funnelSlug, 80), clean(ip, 64), clean(userAgent, 512)]
        );
        if (!rowCount) {
            await db.query(
                `INSERT INTO ad_attributions
                    (visitor_id, email, fbclid, fbc, fbp, utm_source, utm_medium,
                     utm_campaign, utm_content, utm_term, funnel_slug, ip, user_agent)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
                [vid, em,
                 clean(fbclid, 400), clean(fbc, 500), clean(fbp, 128),
                 clean(u.source, 120), clean(u.medium, 120), clean(u.campaign, 200),
                 clean(u.content, 200), clean(u.term, 200),
                 clean(funnelSlug, 80), clean(ip, 64), clean(userAgent, 512)]
            );
        }
    } catch (err) {
        logger.warn('[meta-capi] upsert atribuição falhou: ' + (err && err.message));
    }
}

// Busca a atribuição mais completa do lead (por visitor OU por e-mail)
async function findAttribution({ visitorId, email }) {
    try {
        const vid = String(visitorId || '').slice(0, 80) || null;
        const em = email ? String(email).toLowerCase().trim() : null;
        if (!vid && !em) return null;
        const { rows } = await db.query(
            `SELECT * FROM ad_attributions
              WHERE ($1::text IS NOT NULL AND visitor_id = $1)
                 OR ($2::text IS NOT NULL AND LOWER(email) = $2)
              -- 14/12: a campanha que vale é a da VISITA que gerou o Pix; senão a etiqueta mais recente
              -- COM campanha (mesma ordem do Argos). Antes o fbclid sem campanha vencia → pixel antigo.
              ORDER BY ($1::text IS NOT NULL AND visitor_id = $1 AND utm_campaign IS NOT NULL) DESC,
                       (utm_campaign IS NOT NULL) DESC, (fbclid IS NOT NULL) DESC, updated_at DESC LIMIT 6`,
            [vid, em]
        );
        const a = rows[0] ? Object.assign({}, rows[0]) : null;
        // a visita escolhida (campanha) sem o clique do Face? usa o clique mais recente do MESMO lead (melhora o match)
        if (a && !a.fbclid && !a.fbc) {
            const c = rows.slice(1).filter(r => r.fbclid || r.fbc).sort((x, y) => new Date(y.updated_at) - new Date(x.updated_at))[0];
            if (c) { a.fbclid = c.fbclid; a.fbc = c.fbc; a.updated_at = c.updated_at; if (!a.fbp) a.fbp = c.fbp; }
        }
        return a;
    } catch (_) { return null; }
}

/**
 * Purchase pelo SERVIDOR (04/12) — usado nas vendas da STRIPE, que não tem o
 * pixel da Kirvano no checkout (sem isto a venda da Stripe ficaria invisível
 * pro Facebook). event_id fixo por venda: reenvio do webhook não conta 2x.
 * Kirvano continua com o pixel dela (não mandamos Purchase da Kirvano aqui).
 */
async function sendServerPurchase({ email, visitorId, saleId, value, currency, contentName, gateway, sourceUrl }) {
    return sendServerEvent({ eventName: 'Purchase', email, visitorId, eventId: (gateway || 'srv') + '_' + String(saleId || '').slice(0, 80),
                             value, currency, contentName, sourceUrl });
}

// ── PIXEL POR BM (11/12) ──────────────────────────────────────────────────
// Cada BM tem o próprio pixel. O lead chega com utm_campaign={{campaign.id}};
// o ARGOS sabe de qual BM é cada campanha e quais pixels ela tem
// (GET <argos>/api/claude/pixel-map). O token de cada pixel o dono cola no
// painel (system_settings.meta_bm_pixels.tokens). Sem campanha conhecida →
// pixel padrão do painel de BMs → pixel antigo (meta_pixel, se ligado).
let _bmCfg = { at: 0, val: null };
async function loadBmConfig() {
    if (_bmCfg.val && Date.now() - _bmCfg.at < 60000) return _bmCfg.val;
    let v = {};
    try {
        const { rows: [r] } = await db.query(`SELECT value FROM system_settings WHERE key = 'meta_bm_pixels'`);
        v = (r && r.value && typeof r.value === 'object') ? r.value : {};
    } catch (_) {}
    const cfg = {
        argos_url: String(v.argos_url || '').trim().replace(/\/+$/, ''),
        argos_key: String(v.argos_key || '').trim(),
        tokens: (v.tokens && typeof v.tokens === 'object') ? v.tokens : {},
        choice: (v.choice && typeof v.choice === 'object') ? v.choice : {},   // bm_id → pixel escolhido
        default_pixel_id: String(v.default_pixel_id || '').replace(/\D/g, ''),
        // campanhas de fora (28/12): perfil que não integra com o Argos → [{name, pixel_id, campaigns:[ids]}]
        outside: Array.isArray(v.outside) ? v.outside : [],
    };
    _bmCfg = { at: Date.now(), val: cfg };
    return cfg;
}
function invalidateBmConfig() { _bmCfg = { at: 0, val: null }; _map = { at: 0, val: null, tryAt: 0 }; _act = { at: 0, val: null }; }

let _map = { at: 0, val: null, tryAt: 0 };
let _freshAt = 0;
async function getPixelMap(force) {
    const cfg = await loadBmConfig();
    if (!cfg.argos_url || !cfg.argos_key) return null;
    if (!force && _map.val && Date.now() - _map.at < 30 * 60000) return _map.val;
    if (!force && Date.now() - _map.tryAt < 2 * 60000) return _map.val; // falhou há pouco: usa o antigo
    _map.tryAt = Date.now();
    try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 60000);
        const resp = await fetch(cfg.argos_url + '/api/claude/pixel-map' + (force ? '?fresh=1' : ''), {
            headers: { Authorization: 'Bearer ' + cfg.argos_key }, signal: ctl.signal });
        clearTimeout(t);
        if (!resp.ok) throw new Error('Argos respondeu ' + resp.status);
        const j = await resp.json();
        if (!j || typeof j.campaigns !== 'object' || !Array.isArray(j.bms)) throw new Error('resposta estranha do Argos');
        _map = { at: Date.now(), val: j, tryAt: _map.tryAt };
    } catch (err) {
        logger.warn('[meta-bm] mapa do Argos falhou: ' + (err && err.message));
    }
    return _map.val;
}

async function sendViaArgos(target, body) {
    const cfg = await loadBmConfig();
    if (!cfg.argos_url || !cfg.argos_key) return false;
    try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 15000);
        const resp = await fetch(cfg.argos_url + '/api/claude/capi', {
            method: 'POST', signal: ctl.signal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.argos_key },
            body: JSON.stringify({ bm_id: target.bm_id, pixel_id: target.pixel_id, data: body.data, test_event_code: body.test_event_code }),
        });
        clearTimeout(t);
        const j = await resp.json().catch(() => ({}));
        if (!resp.ok || !j.ok) { logger.warn('[meta-bm] Argos não enviou: ' + (j.error || resp.status)); return false; }
        return true;
    } catch (err) { logger.warn('[meta-bm] Argos falhou: ' + (err && err.message)); return false; }
}
// Testa o token de um pixel de fora com um evento de TESTE (não conta como venda)
async function outsidePixelTest(pixelId) {
    const cfg = await loadBmConfig();
    const token = String(cfg.tokens[pixelId] || '').trim();
    if (!token) return { ok: false, error: 'Falta o token deste pixel' };
    const code = 'TEST' + (Math.floor(Math.random() * 90000) + 10000);
    try {
        const resp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
            method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ test_event_code: code, data: [{ event_name: 'PageView', event_time: Math.floor(Date.now() / 1000),
                event_id: 'teste_' + code, action_source: 'system_generated', // sem endereço de site: é só pra validar o token
                user_data: { external_id: sha256('teste-painel') } }] }),
        });
        const j = await resp.json().catch(() => ({}));
        if (resp.ok && j.events_received) return { ok: true, code };
        return { ok: false, error: String((j.error && (j.error.error_user_msg || j.error.message)) || ('Facebook respondeu ' + resp.status)).split(token).join('***').slice(0, 220) };
    } catch (_) { return { ok: false, error: 'Não consegui falar com o Facebook' }; }
}
async function argosPixelTest() {
    const cfg = await loadBmConfig();
    if (!cfg.argos_url || !cfg.argos_key) throw new Error('Argos não conectado');
    const resp = await fetch(cfg.argos_url + '/api/claude/pixel-test', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.argos_key }, body: '{}' });
    if (!resp.ok) throw new Error('Argos respondeu ' + resp.status + ' (deploy do Argos feito?)');
    return resp.json();
}

// BMs ATIVAS (15/12): não arquivadas no Argos (o mapa só traz essas), com pixel, e que tiveram lead de
// campanha delas nos últimos 7 dias. 15 min em memória.
let _act = { at: 0, val: null };
async function activeBms(map) {
    if (_act.val && Date.now() - _act.at < 15 * 60000) return _act.val;
    const set = new Set();
    try {
        const { rows } = await db.reportQuery(
            `SELECT DISTINCT utm_campaign FROM ad_attributions WHERE updated_at > NOW() - INTERVAL '7 days' AND utm_campaign IS NOT NULL`);
        for (const r of rows) { const b = map.campaigns[String(r.utm_campaign).replace(/\D/g, '')]; if (b != null) set.add(b); }
    } catch (_) { return _act.val || set; }
    _act = { at: Date.now(), val: set };
    return set;
}
function bmTarget(cfg, bm, how) {
    const chosen = String(cfg.choice[bm.id] || '');
    const px = bm.pixels.find(p => p.id === chosen) || bm.pixels[0];
    const t = cfg.tokens[px.id];
    // token do pixel colado no painel → envia direto; senão o Argos envia com a chave da BM
    if (typeof t === 'string' && t.trim()) return { pixel_id: px.id, token: t.trim(), how, bm: bm.name };
    return { pixel_id: px.id, bm_id: bm.id, via: 'argos', how, bm: bm.name };
}
// Quais pixels recebem o evento deste lead (regra do dono, 15/12):
//  campanha conhecida → SÓ o pixel da BM dela; sem campanha conhecida → o pixel de cada BM ATIVA;
//  pixel antigo (meta_pixel) e "pixel padrão" → nunca mais.
//  campanha DE FORA (cadastrada no painel com pixel + token) → SÓ o pixel dela, sem depender do Argos.
function outsideTarget(cfg, camp) {
    if (!camp) return null;
    const o = (cfg.outside || []).find(x => x && x.pixel_id && Array.isArray(x.campaigns) && x.campaigns.includes(camp));
    const t = o && cfg.tokens[o.pixel_id];
    return typeof t === 'string' && t.trim() ? { pixel_id: o.pixel_id, token: t.trim(), how: 'fora', bm: o.name || 'Campanha de fora' } : null;
}
async function resolveTargets(attr) {
    const cfg = await loadBmConfig();
    const camp = String((attr && attr.utm_campaign) || '').replace(/\D/g, '');
    const out = outsideTarget(cfg, camp);
    if (out) return [out];
    let map = await getPixelMap();
    if (!map) return [];
    if (camp) {
        // campanha nova (criada depois do mapa): pede o mapa fresco ao Argos (no máx. 1x a cada 5 min)
        if (map.campaigns[camp] == null && Date.now() - _freshAt > 5 * 60000) { _freshAt = Date.now(); map = (await getPixelMap(true)) || map; }
        const bmId = map.campaigns[camp];
        const bm = bmId != null && map.bms.find(b => b.id === bmId);
        if (bm && (bm.pixels || []).length) return [bmTarget(cfg, bm, 'bm')];
    }
    const act = await activeBms(map);
    return map.bms.filter(b => act.has(b.id) && (b.pixels || []).length).map(b => bmTarget(cfg, b, 'todas'));
}

// últimos envios (painel mostra pra conferir)
const _recent = [];
function recentSends() { return _recent.slice(); }

// fbc com mais de ~90 dias o Face recusa ("fbclid expirado"): não manda
function freshFbc(attr) {
    if (!attr) return null;
    const LIM = 88 * 86400000;
    if (attr.fbc) {
        const ts = parseInt(String(attr.fbc).split('.')[2], 10);
        if (ts > 0 && Date.now() - ts < LIM) return attr.fbc;
        if (ts > 0) return null; // clique vencido: não reenvia o mesmo fbclid com data nova
    }
    const at = attr.updated_at ? new Date(attr.updated_at).getTime() : 0;
    if (attr.fbclid && at && Date.now() - at < LIM) return fbcFromFbclid(attr.fbclid, at);
    return null;
}

async function sendServerEvent({ eventName, email, visitorId, eventId, value, currency, contentName, sourceUrl }) {
    try {
        if (!email) return false;
        const attr = await findAttribution({ visitorId, email });
        const targets = await resolveTargets(attr);
        const fbc = freshFbc(attr);
        const ev = {
            event_name: eventName,
            event_id: eventId,
            event_source_url: sourceUrl || 'https://m.membrosvips.com/', // sourceUrl = página do Pix que exibiu o pedido (lib/pay-page.js)
            user_data: buildUserData({
                email,
                ip: attr && attr.ip, userAgent: attr && attr.user_agent,
                fbp: attr && attr.fbp, fbc,
                externalId: attr && attr.visitor_id,
            }),
            custom_data: {
                currency: currency || 'BRL',
                value: Math.round((Number(value) || 0) * 100) / 100,
                content_name: contentName ? String(contentName).slice(0, 120) : undefined,
                content_type: 'product',
            },
        };
        const log = (t, ok) => {
            _recent.unshift({ at: new Date().toISOString(), event: eventName, value: Number(value) || 0,
                              pixel: t ? t.pixel_id : null, bm: t ? t.bm : null, how: t ? t.how : 'nenhum',
                              campaign: (attr && attr.utm_campaign) || null, ok: !!ok });
            if (_recent.length > 40) _recent.length = 40;
            // histórico gravado (14/12): pra conferir campanha × pixel de cada venda
            db.query(`INSERT INTO capi_sends (event, event_id, email, campaign, bm, pixel, how, has_fbc, has_fbp, value, ok)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [eventName, String(eventId || '').slice(0, 120), String(email).toLowerCase().slice(0, 255),
                 (attr && attr.utm_campaign) || null, t ? t.bm : null, t ? t.pixel_id : null,
                 t ? t.how : 'nenhum', !!fbc, !!(attr && attr.fbp), Number(value) || 0, !!ok]).catch(() => {});
        };
        if (!targets.length) { log(null, false); return false; }
        const oks = await Promise.all(targets.map(t => sendCapiEvents([ev], t).then(ok => { log(t, ok); return ok; })));
        return oks.some(Boolean);
    } catch (err) {
        logger.warn('[meta-capi] ' + eventName + ' falhou: ' + (err && err.message));
        return false;
    }
}

module.exports = {
    sendServerPurchase, sendServerEvent, argosPixelTest, outsidePixelTest, loadBmConfig, invalidateBmConfig, getPixelMap, resolveTargets, recentSends,
    loadMetaConfig, invalidateMetaConfig, publicMetaConfig,
    sha256, sha256Phone, buildUserData, fbcFromFbclid, freshFbc,
    sendCapiEvents, upsertAttribution, findAttribution,
};
