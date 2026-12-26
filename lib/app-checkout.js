/**
 * lib/app-checkout.js — CHECKOUT NO APP (Pix da Stripe) por CATEGORIA
 *
 * Todo botão de compra do app termina num link da Kirvano (MV_buy). Com este
 * checkout ligado, o app pergunta aqui "esse link tem checkout no app?" e,
 * se tiver, abre o popup da categoria (grupos, passe, VIP/Premium, chamada,
 * encontros, vídeos, catálogo, presentes) com as caixinhas (order bump +
 * vitalício) e gera o Pix da Stripe com TUDO somado. A venda libera cada item.
 *
 * Qualquer coisa faltando (sem preço, produto desligado, erro) = Kirvano, como
 * sempre. O preço SEMPRE sai daqui (o app nunca manda valor).
 *
 * Config em system_settings.app_checkout (painel Gateways → "Checkout no app"):
 *   { mode: 'off'|'pct'|'all', pct, ab: 'split'|'A'|'B', exclude: [productId],
 *     cats: { <cat>: { vit, vit_vip, bump: { offer, price, old, title, sub, img } } } }
 * Teste A/B: A = 2 caixinhas (bump + vitalício) e vai direto pro Pix;
 *            B = 1 caixinha + oferta do vitalício ao tocar em pagar.
 */
const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');

const CATS = ['grupos', 'passe', 'chats', 'chamada', 'encontros', 'videos', 'catalogo', 'presentes'];
const NO_VIT = new Set(['chamada', 'catalogo', 'presentes']); // compra única, nada a "eternizar"
const DEFAULT = {
    mode: 'off', pct: 30, ab: 'split', exclude: [],
    cats: {
        grupos: { vit: 14.90 }, passe: { vit: 29.90 }, chats: { vit: 19.90, vit_vip: 14.90 },
        chamada: {}, encontros: { vit: 14.90 }, videos: { vit: 14.90 }, catalogo: {}, presentes: {},
    },
};
const TTL = 30 * 1000;
let cache = { val: null, at: 0 };

const money = v => {
    const n = parseFloat(String(v == null ? '' : v).replace(',', '.'));
    return n > 0 && n < 10000 ? Math.round(n * 100) / 100 : null;
};
const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const url = v => (/^https:\/\/\S+$/.test(String(v || '').trim()) ? String(v).trim().slice(0, 500) : '');

function sanitize(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const out = {
        mode: ['off', 'pct', 'all'].includes(c.mode) ? c.mode : 'off',
        pct: Math.min(100, Math.max(1, parseInt(c.pct, 10) || 30)),
        ab: ['split', 'A', 'B'].includes(c.ab) ? c.ab : 'split',
        exclude: (Array.isArray(c.exclude) ? c.exclude : String(c.exclude || '').split(/[\s,]+/))
            .map(x => parseInt(x, 10)).filter(x => x > 0).slice(0, 200),
        cats: {},
        // quanto o VIP paga pra virar Premium no Pix do app (decisão do dono 13/12: 24,90)
        // "Prefiro pagar no cartão" (leva pra Kirvano) escondido no popup — decisão do dono 20/12, liga/desliga no painel
        no_card: c.no_card === true || c.no_card === 'true',
        upgrade_price: (() => { const n = parseFloat(String(c.upgrade_price == null ? '24.90' : c.upgrade_price).replace(',', '.')); return n >= 1 && n <= 500 ? Math.round(n * 100) / 100 : 24.9; })(),
    };
    const cats = c.cats && typeof c.cats === 'object' ? c.cats : {};
    for (const k of CATS) {
        const x = cats[k] && typeof cats[k] === 'object' ? cats[k] : (raw ? {} : DEFAULT.cats[k]);
        const b = x.bump && typeof x.bump === 'object' ? x.bump : {};
        const o = { off: x.off === true };
        if (!NO_VIT.has(k)) { o.vit = money(x.vit); if (k === 'chats') o.vit_vip = money(x.vit_vip); }
        // days = quantos dias vale o acesso SEM o vitalício (vazio = pra sempre, e aí a caixinha do vitalício não aparece)
        if (!NO_VIT.has(k)) { const dd = parseInt(x.days, 10); if (dd >= 1 && dd <= 365) o.days = dd; }
        // bump = caixinha principal; bump2 = reserva (ele está comprando o produto da 1ª, ou já tem)
        const cleanBump = bb => {
            bb = bb && typeof bb === 'object' ? bb : {};
            const offer = parseInt(bb.offer, 10);
            return offer > 0 && money(bb.price)
                ? { offer, price: money(bb.price), old: money(bb.old), title: str(bb.title, 60), sub: str(bb.sub, 90), img: url(bb.img), rb: str(bb.rb, 24) } : null;
        };
        for (const bk of ['bump', 'bump2']) {
            const cb = cleanBump(bk === 'bump' ? b : x.bump2);
            if (cb) o[bk] = cb;
        }
        // TESTE DE CAIXINHAS (20/12): outras caixinhas que disputam com a principal. Cada lead vê sempre a mesma
        // (sorteio fixo); o relatório compara quanto cada uma rende por quem viu. Vazio = sem teste.
        const ts = (Array.isArray(x.tests) ? x.tests : []).map(cleanBump).filter(Boolean).slice(0, 3);
        if (ts.length) o.tests = ts;
        // TESTE DE PREÇO (metade dos leads da categoria, fixo por lead): outro valor do vitalício e/ou desconto % no produto.
        // No relatório esses leads saem com a letra P.
        const pt = x.pt && typeof x.pt === 'object' ? x.pt : {};
        const po = { on: pt.on === true || pt.on === 'true', vit: NO_VIT.has(k) ? null : money(pt.vit), vit_vip: k === 'chats' ? money(pt.vit_vip) : null,
                     off: Math.min(60, Math.max(0, parseInt(pt.off, 10) || 0)), cap: k === 'chats' ? null : money(pt.cap) };
        if (po.vit || po.vit_vip || po.off || po.cap) o.pt = po;
        // cap = preço MÁXIMO do produto neste checkout (ex.: chamadas no máx. 19,90; o preço cheio aparece riscado). Vale pra todos os leads.
        if (k !== 'chats' && money(x.cap)) o.cap = money(x.cap);
        const ph = (Array.isArray(x.photos) ? x.photos : String(x.photos || '').split(/\s+/)).map(url).filter(Boolean).slice(0, 6);
        if (ph.length) o.photos = ph;
        out.cats[k] = o;
    }
    // fotos por PRODUTO: "id | url url url" (uma linha por produto) — vence a da categoria
    out.photos_by_product = {};
    const pbp = c.photos_by_product;
    const lines = typeof pbp === 'string' ? pbp.split('\n') : Object.keys(pbp && typeof pbp === 'object' ? pbp : {}).map(k => k + ' | ' + [].concat(pbp[k]).join(' '));
    for (const ln of lines.slice(0, 200)) {
        const m = String(ln).match(/^\s*(\d+)\s*\|(.*)$/);
        if (!m) continue;
        const us = m[2].split(/\s+/).map(url).filter(Boolean).slice(0, 6);
        if (us.length) out.photos_by_product[m[1]] = us;
    }
    // CAIXINHA POR PRODUTO (24/12): "produto | oferta | preço | preço riscado" (uma linha por produto).
    // Quem compra o produto X vê a oferta Y na caixinha (ex.: conteúdo que combina); sem linha = caixinha da categoria.
    out.bump_by_product = {};
    const bbp = c.bump_by_product;
    const bl = typeof bbp === 'string' ? bbp.split('\n')
        : Object.keys(bbp && typeof bbp === 'object' ? bbp : {}).map(k => [k, bbp[k].offer, bbp[k].price, bbp[k].old || ''].join(' | '));
    for (const ln of bl.slice(0, 300)) {
        const m = String(ln).split('|').map(x => x.trim());
        const pid = parseInt(m[0], 10), offer = parseInt(m[1], 10), pr = money(m[2]);
        if (pid > 0 && offer > 0 && pr) out.bump_by_product[pid] = { offer, price: pr, old: money(m[3]), title: '', sub: '', img: '', rb: '' };
    }
    return out;
}

async function getConfig() {
    if (cache.val && Date.now() - cache.at < TTL) return cache.val;
    try {
        const { rows: [r] } = await db.query(`SELECT value FROM system_settings WHERE key = 'app_checkout'`);
        cache = { val: r ? sanitize(r.value) : sanitize(null), at: Date.now() };
    } catch (err) {
        logger.warn('app_checkout: ' + err.message);
        if (!cache.val) return { ...sanitize(null), mode: 'off' };
    }
    return cache.val;
}

async function saveConfig(raw, by) {
    const clean = sanitize(raw || {});
    await db.query(
        `INSERT INTO system_settings (key, value, description, updated_by, updated_at)
         VALUES ('app_checkout', $1::jsonb, 'Checkout no app (Pix Stripe por categoria + caixinhas + A/B)', $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [JSON.stringify(clean), by || 'admin']);
    cache = { val: clean, at: Date.now() };
    return clean;
}

const h100 = s => parseInt(crypto.createHash('md5').update(String(s)).digest('hex').slice(0, 8), 16) % 100;
// lead está no lado "preço de teste" da categoria? (fixo por lead)
const ptArm = (cfg, cat, key) => { const t = cfg && cfg.cats && cfg.cats[cat] && cfg.cats[cat].pt; return !!(t && t.on && key && h100(key + '|pt|' + cat) < 50); };

// Rostinhos (modelos ativas com foto) — 10 min em memória
let faces = { list: [], at: 0 };
async function facePool() {
    if (faces.list.length && Date.now() - faces.at < 600000) return faces.list;
    try {
        const { rows } = await db.query(
            `SELECT avatar_url FROM chats WHERE active = true AND COALESCE(is_support,false) = false
               AND avatar_url ~ '^https://' AND (listed = true OR enc_enabled = true)
             ORDER BY random() LIMIT 40`);
        faces = { list: rows.map(r => r.avatar_url), at: Date.now() };
    } catch (_) {}
    return faces.list;
}
const pick = (arr, n, seed) => {
    if (!arr.length) return [];
    const out = [];
    for (let i = 0; i < n; i++) out.push(arr[(seed + i * 7) % arr.length]);
    return out;
};
// wsrv = foto leve (~12KB) pro Android fraco; o app cai pra original se falhar
const thumb = (u, w) => (/^https:\/\//.test(u || '') ? 'https://wsrv.nl/?url=' + encodeURIComponent(u) + '&w=' + (w || 240) + '&q=70&output=webp' : '');

// Fotos que o lead VÊ dentro do grupo (pastas do roteiro no Bunny) — 10 min em memória
const _gph = new Map();
const _gphLoading = new Map();
function groupMediaPhotos(groupId) {
    const c = _gph.get(groupId);
    if (c && Date.now() - c.at < 600000) return Promise.resolve(c.list);
    if (_gphLoading.has(groupId)) return _gphLoading.get(groupId);
    const p = loadGroupMediaPhotos(groupId).finally(() => _gphLoading.delete(groupId));
    _gphLoading.set(groupId, p);
    // memória antiga continua valendo enquanto atualiza
    return c ? Promise.resolve(c.list) : p;
}
async function loadGroupMediaPhotos(groupId) {
    let list = [];
    try {
        const { rows: [g] } = await db.query(`SELECT * FROM groups WHERE id = $1`, [groupId]);
        if (g) {
            await require('../routes/user-groups').hydrateGroupMedia(g);
            const all = [];
            for (const k of Object.keys(g.media_folder_urls || {})) all.push(...g.media_folder_urls[k]);
            all.push(...(g.media_image_urls || []));
            list = [...new Set(all.filter(u => /^https:\/\//.test(u)))].slice(0, 300);
        }
    } catch (err) { logger.warn('[app-checkout] fotos do grupo: ' + err.message); }
    _gph.set(groupId, { at: Date.now(), list });
    if (_gph.size > 200) _gph.clear();
    return list;
}
let _vthumbs = { at: 0, list: [] };
async function videoThumbs() {
    if (Date.now() - _vthumbs.at < 600000) return _vthumbs.list;
    try {
        const { rows } = await db.query(`SELECT thumbnail_url FROM explore_videos WHERE active = true AND thumbnail_url ~ '^https://' ORDER BY position NULLS LAST, id DESC LIMIT 12`);
        _vthumbs = { at: Date.now(), list: rows.map(r => r.thumbnail_url) };
    } catch (_) { _vthumbs = { at: Date.now(), list: [] }; }
    return _vthumbs.list;
}

async function offerByUuid(uuid) {
    const { rows: [o] } = await db.query(
        `SELECT po.id, po.offer_id, po.product_id, po.duration_days, po.price AS offer_price, COALESCE(po.is_premium,false) AS is_premium,
                p.name, p.price AS product_price, p.banner_url, p.is_chat_plan, p.is_group_pass, p.product_type, p.extra_data,
                p.call_photo_url, p.video_call_id, p.is_active
           FROM product_offers po JOIN products p ON p.id = po.product_id
          WHERE po.gateway = 'kirvano' AND po.offer_id = $1 AND COALESCE(po.is_active, true) = true
          LIMIT 1`, [uuid]);
    return o || null;
}
async function planByUuid(uuid) {
    const { rows: [p] } = await db.query(
        `SELECT id, product_id, name, price, original_price, is_premium, checkout_url FROM product_plans
          WHERE active = true AND checkout_url ILIKE $1 ORDER BY display_order LIMIT 1`, ['%' + uuid + '%']);
    return p || null;
}
const uuidOf = u => ((String(u || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [])[0] || '').toLowerCase();

// 'prem' | 'vip' | null — o que o lead já tem do produto do chat
async function chatTier(email, productId) {
    if (!email) return null;
    try {
        const { rows } = await db.query(
            `SELECT (COALESCE(po.is_premium, false) OR ua.metadata->>'premium' = 'true') AS prem
               FROM user_access ua LEFT JOIN product_offers po ON po.id = ua.offer_id
              WHERE LOWER(ua.email) = $1 AND ua.product_id = $2 AND ua.status = 'active'
                AND (ua.expires_at IS NULL OR ua.expires_at > NOW())`, [email, productId]);
        if (!rows.length) return null;
        return rows.some(r => r.prem) ? 'prem' : 'vip';
    } catch (_) { return null; }
}
async function hasAccess(email, productId) {
    if (!email || !productId) return false;
    try {
        const { rows } = await db.query(
            `SELECT 1 FROM user_access WHERE LOWER(email) = $1 AND product_id = $2 AND status = 'active'
               AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`, [email, productId]);
        return rows.length > 0;
    } catch (_) { return false; }
}

function catOf(o, group) {
    const x = o.extra_data || {};
    if (x.kind === 'gift') return 'presentes';
    if (o.product_type === 'video_call') return 'chamada';
    if (o.is_chat_plan) return 'chats';
    if (o.is_group_pass) return 'passe';
    if (group) return 'grupos';
    if (/encontro/i.test(o.name)) return 'encontros';
    if (/v[ií]deo|live/i.test(o.name)) return 'videos';
    return 'catalogo';
}

/**
 * Monta o checkout do link clicado. null = não tem (vai pra Kirvano).
 * opts: { url, ref, vid, email, city, plan }
 */
async function resolve(opts) {
    const cfg = await getConfig();
    if (cfg.mode === 'off') return null;
    const vid = str(opts.vid, 80) || str(opts.email, 80);
    if (cfg.mode === 'pct' && h100((vid || Math.random()) + '|ck') >= cfg.pct) return null;
    const uuid = uuidOf(opts.url);
    if (!uuid) return null;
    const ref = str(opts.ref, 60);
    const email = str(opts.email, 255).toLowerCase();

    const o = await offerByUuid(uuid);
    if (!o || o.is_active === false || cfg.exclude.includes(o.product_id)) return null;
    const plan = await planByUuid(uuid);
    const price = money(plan && plan.price) || money(o.offer_price) || money(o.product_price);
    if (!price || price < 1) return null;

    const { rows: [group] } = await db.query(
        `SELECT id, name, avatar_url, members_count, online_count FROM groups WHERE product_id = $1 AND active = true
          ORDER BY (('group_' || id) = $2) DESC, members_count DESC LIMIT 1`, [o.product_id, ref]).catch(() => ({ rows: [] }));
    let cat = catOf(o, group);
    const cc = cfg.cats[cat] || {};
    if (cc.off) return null;

    const pool = await facePool();
    const seed = h100(vid + uuid);
    const city = opts.city || '';
    const withCity = s => String(s || '').replace(/\{cidade\}/gi, city || 'sua região').replace(/\b(de|da|do) sua região/i, 'da sua região');
    const out = {
        cat, uuid, product_id: o.product_id, price, old: money(plan && plan.original_price),
        title: o.name, sub: 'Libera na hora, direto aqui no app', tag: '', photos: [], faces: pick(pool, 4, seed).map(u => thumb(u, 90)),
        enter: '/?go=compras', items: [{ offer_id: o.offer_id, amount: price, name: o.name }],
        lifetime_now: !(o.duration_days > 0),
    };
    if (out.old && out.old <= price) out.old = null;
    const ph3 = pick(pool, 3, seed + 3).map(u => thumb(u, 260));

    if (cat === 'grupos') {
        out.title = withCity(group.name);
        const gm = pick(await Promise.race([groupMediaPhotos(group.id), new Promise(r => setTimeout(() => r([]), 2500))]), 2, seed).map(u => thumb(u, 260));
        out.photos = [gm[0] || ph3[0], thumb(group.avatar_url, 260) || ph3[1], gm[1] || ph3[2]].filter(Boolean);
        const on = group.online_count || Math.max(9, Math.round((group.members_count || 200) * 0.14));
        out.tag = '🔥 ' + on + ' ONLINE AGORA';
        out.sub = (group.members_count ? Number(group.members_count).toLocaleString('pt-BR') + ' membros · ' : '') + 'libera na hora';
        out.enter = '/?group=' + group.id;
    } else if (cat === 'passe') {
        const cg = parseInt((/^group_(\d+)$/.exec(ref) || [])[1], 10) || 0;
        const { rows: gs0 } = await db.query(
            `SELECT avatar_url FROM groups WHERE active = true AND product_id IS NOT NULL AND avatar_url ~ '^https://'
              ORDER BY (id = $1) DESC, members_count DESC LIMIT 3`, [cg]).catch(() => ({ rows: [] }));
        const gs = gs0.length === 3 ? [gs0[1], gs0[0], gs0[2]] : gs0; // o 1º (clicado/maior) vai pro MEIO
        const { rows: [n] } = await db.query(`SELECT COUNT(*)::int AS n FROM groups WHERE active = true AND product_id IS NOT NULL`).catch(() => ({ rows: [{ n: 0 }] }));
        out.photos = gs.length >= 3 ? gs.map(g => thumb(g.avatar_url, 260)) : ph3;
        out.tag = '🔥 ' + (n.n || 10) + ' GRUPOS LIBERADOS';
        out.sub = 'Todos os grupos do app, de uma vez';
        out.badge = (n.n || 10) + ' GRUPOS POR 1 PREÇO';
        out.enter = '/?go=groups';
    } else if (cat === 'chats') {
        // as 2 opções (VIP e PREMIUM) — upgrade/outros planos viram checkout simples
        const { rows: pls } = await db.query(
            `SELECT name, price, original_price, is_premium, checkout_url FROM product_plans
              WHERE product_id = $1 AND active = true ORDER BY display_order`, [o.product_id]);
        const find = prem => pls.find(p => !!p.is_premium === prem && !/upgrade|diferen/i.test(p.name) && uuidOf(p.checkout_url));
        const pv = find(false), pp = find(true);
        let clicked = pp && uuidOf(pp.checkout_url) === uuid ? 'prem' : (pv && uuidOf(pv.checkout_url) === uuid ? 'vip' : null);
        // UPGRADE: quem já é VIP (e não Premium) paga só a diferença, seja qual for o botão que tocou
        const { rows: [up] } = await db.query(
            `SELECT offer_id, price FROM product_offers WHERE product_id = $1 AND COALESCE(is_active, true) = true
               AND LOWER(offer_name) = 'upgrade premium' AND gateway = 'kirvano'
               AND offer_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' LIMIT 1`, [o.product_id]).catch(() => ({ rows: [] }));
        const tier = await chatTier(email, o.product_id);
        // preço do upgrade: o do painel (Checkout no app → Upgrade, padrão 24,90)
        const upPrice = up && (cfg.upgrade_price || money(up.price) || (pv && pp && money(pp.price) - money(pv.price) >= 1 ? Math.round((money(pp.price) - money(pv.price)) * 100) / 100 : 0));
        if (up && upPrice && tier === 'vip') {
            let model = null;
            const cm = /^chat_(\d+)$/.exec(ref);
            if (cm) ({ rows: [model] } = await db.query(`SELECT id, name, avatar_url FROM chats WHERE id = $1`, [parseInt(cm[1], 10)]).catch(() => ({ rows: [] })));
            cat = out.cat = 'catalogo';
            out.upgrade = true;
            out.price = upPrice;
            out.old = pp ? money(pp.price) : null;
            if (out.old && out.old <= out.price) out.old = null;
            out.items = [{ offer_id: up.offer_id.toLowerCase(), amount: out.price, name: 'Upgrade PREMIUM' }];
            out.title = 'Vire PREMIUM';
            out.sub = 'Você já é VIP: paga só a diferença · libera na hora';
            out.lifetime_now = true;
            out.photos = [(model && thumb(model.avatar_url, 420)) || ph3[1]];
            out.enter = model ? '/?chat=' + model.id : '/?go=chats';
        } else {
        if (!clicked && up && uuidOf(up.offer_id) === uuid) clicked = 'prem'; // link de upgrade tocado por quem não é VIP → Premium normal
        if (!pv || !pp || !clicked) {
            cat = out.cat = 'catalogo';
        } else {
            const [ov, op] = await Promise.all([offerByUuid(uuidOf(pv.checkout_url)), offerByUuid(uuidOf(pp.checkout_url))]);
            if (!ov || !op) { cat = out.cat = 'catalogo'; }
            else {
                out.plans = {
                    vip: { offer_id: ov.offer_id, price: money(pv.price), old: money(pv.original_price), name: 'VIP', lifetime_now: !(ov.duration_days > 0), url: pv.checkout_url },
                    prem: { offer_id: op.offer_id, price: money(pp.price), old: money(pp.original_price), name: 'PREMIUM', lifetime_now: !(op.duration_days > 0), url: pp.checkout_url },
                };
                if (!out.plans.vip.price || !out.plans.prem.price) { cat = out.cat = 'catalogo'; delete out.plans; }
                else {
                    out.sel = clicked;
                    let model = null;
                    const cm = /^chat_(\d+)$/.exec(ref);
                    if (cm) {
                        const { rows: [ch] } = await db.query(`SELECT id, name, avatar_url FROM chats WHERE id = $1`, [parseInt(cm[1], 10)]).catch(() => ({ rows: [] }));
                        if (ch) model = ch;
                    }
                    out.model = model ? { name: String(model.name || '').split(' ')[0], avatar: thumb(model.avatar_url, 260) } : null;
                    out.photos = [ph3[0], (model && thumb(model.avatar_url, 260)) || ph3[1], ph3[2]];
                    out.tag = '📍 ' + (24 + (seed % 30)) + ' PERTO DE VOCÊ ONLINE';
                    out.enter = model ? '/?chat=' + model.id : '/?go=chats';
                }
            }
        }
        }
    } else if (cat === 'chamada') {
        let vc = null;
        if (o.video_call_id) {
            const { rows: [v] } = await db.query(`SELECT model_name, model_photo, video_url FROM video_calls WHERE id = $1`, [o.video_call_id]).catch(() => ({ rows: [] }));
            vc = v || null;
        }
        const nm = (vc && vc.model_name) || String(o.name || '').replace(/chamada(\s+de\s+v[ií]deo)?(\s+com)?(\s+(a|o)\b)?/i, '').trim() || 'Ela';
        out.model = { name: nm.split(' ')[0], photo: thumb((vc && vc.model_photo) || o.call_photo_url || o.banner_url, 420) };
        out.title = out.model.name;
        out.enter = '/?go=compras';
    } else if (cat === 'encontros') {
        out.photos = pick(pool, 6, seed + 5).map(u => thumb(u, 160));
        out.likes = 8 + (seed % 9);
        out.enter = '/?go=encontros';
    } else if (cat === 'videos') {
        const vt = pick(await videoThumbs(), 3, seed).map(u => thumb(u, 300));
        out.photos = vt.length >= 3 ? vt : ph3;
        out.enter = '/?go=videos';
    } else if (cat === 'presentes') {
        const gm = /^gift_(\d+)$/.exec(ref);
        let ch = null;
        if (gm) ({ rows: [ch] } = await db.query(`SELECT id, name, avatar_url FROM chats WHERE id = $1`, [parseInt(gm[1], 10)]).catch(() => ({ rows: [] })));
        out.model = { name: ch ? String(ch.name || '').split(' ')[0] : 'ela', avatar: thumb(ch && ch.avatar_url, 200) || ph3[1] };
        out.enter = ch ? '/?chat=' + ch.id : '/?go=chats';
    }
    if (cat === 'catalogo' && !out.upgrade) {
        out.photos = [thumb(o.banner_url, 420) || ph3[1]];
        out.enter = '/?go=compras';
    }

    // ── Fotos escolhidas no painel (produto > categoria) ──
    const manual = (cfg.photos_by_product || {})[o.product_id] || (cfg.cats[cat] || {}).photos;
    if (manual && manual.length && !out.upgrade) out.photos = manual.map(u => thumb(u, cat === 'catalogo' ? 420 : 260));

    // ── Caixinha 1: order bump (produto que ele ainda não tem) ──
    const ccat = cfg.cats[cat] || {};
    // com teste: a principal e as de teste dividem os leads por igual (fixo por lead); a que ele não pode
    // ver (já tem / é o que está comprando) passa a vez pra próxima, e por último a reserva
    const cands = [ccat.bump].concat(ccat.tests || []).filter(Boolean);
    const start = cands.length > 1 ? h100((vid || email) + '|bt|' + cat) % cands.length : 0;
    const order = cands.map((_, i) => cands[(start + i) % cands.length]).concat([ccat.bump2]);
    // caixinha própria do produto (painel) vem antes de tudo; se ele já tem, segue a ordem da categoria
    const own = (cfg.bump_by_product || {})[o.product_id];
    if (own && !out.upgrade) order.unshift(own);
    for (const cb of order) {
        if (!cb || out.bump) continue;
        try {
            const { rows: [b] } = await db.query(
                `SELECT po.id, po.offer_id, po.product_id, p.name, p.banner_url FROM product_offers po JOIN products p ON p.id = po.product_id
                  WHERE po.id = $1 AND po.gateway = 'kirvano' AND po.offer_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    AND COALESCE(po.is_active,true) = true AND COALESCE(p.is_active,true) = true`, [cb.offer]);
            if (b && b.product_id !== o.product_id && !(await hasAccess(email, b.product_id))) {
                const nm = out.model ? out.model.name : '';
                const t = s => withCity(String(s || '').replace(/\{nome\}/gi, nm || 'ela'));
                out.bump = {
                    offer_id: b.offer_id, product_id: b.product_id, price: cb.price, old: cb.old && cb.old > cb.price ? cb.old : null,
                    title: t(cb.title) || ('+ ' + b.name), sub: t(cb.sub), img: thumb(cb.img || b.banner_url, 120),
                    rb: cb.rb || 'OFERTA DE HOJE', name: t(cb.title).replace(/^\+\s*/, '') || b.name,
                };
                out.bk = cb.offer + '@' + cb.price; // qual caixinha ele viu (oferta@preço) → relatório do teste
            }
        } catch (err) { logger.warn('[app-checkout] bump: ' + err.message); }
    }
    // ── Caixinha 2: vitalício (valor A MAIS; só onde o plano vence) ──
    if (!NO_VIT.has(cat)) {
        // prazo definido no painel pra categoria: a oferta que não vencia passa a valer N dias neste checkout
        // plano que já se chama VITALÍCIO (ex.: Clube 29,90) continua pra sempre: sem prazo e sem caixinha
        if (ccat.days && !(plan && /vital/i.test(plan.name || ''))) {
            if (out.lifetime_now) { out.lifetime_now = false; out.days = ccat.days; if (/libera na hora/i.test(out.sub || '')) out.sub = out.sub.replace(/,? direto aqui no app$/i, '') + ' · ' + ccat.days + ' dias de acesso'; }
            if (out.plans) for (const k of ['vip', 'prem']) if (out.plans[k].lifetime_now) { out.plans[k].lifetime_now = false; out.plans[k].days = ccat.days; }
        }
        if (cat === 'chats' && out.plans) {
            const v = { prem: !out.plans.prem.lifetime_now && ccat.vit, vip: !out.plans.vip.lifetime_now && (ccat.vit_vip || ccat.vit) };
            if (v.prem || v.vip) out.vit = { prem: v.prem || null, vip: v.vip || null };
        } else if (!out.lifetime_now && ccat.vit) {
            out.vit = { price: ccat.vit };
        }
    }
    const setPrice = np => { if (np >= 1 && np < out.price) { if (!out.old) out.old = out.price; out.price = np; out.items[0].amount = np; } };
    if (ccat.cap && !out.plans && !out.upgrade) setPrice(ccat.cap);
    // ── Teste de preço (metade dos leads): vitalício com outro valor e/ou desconto no produto ──
    if (!out.upgrade && ptArm(cfg, cat, vid || email)) {
        const t = ccat.pt;
        if (out.vit) {
            if (out.vit.price && t.vit) out.vit.price = t.vit;
            if (out.vit.prem && t.vit) out.vit.prem = t.vit;
            if (out.vit.vip && (t.vit_vip || t.vit)) out.vit.vip = t.vit_vip || t.vit;
        }
        if (t.off && !out.plans) {
            setPrice(Math.floor(out.price * (1 - t.off / 100)) + 0.9);
        }
        if (t.cap && !out.plans) setPrice(t.cap);
        out.pt = true;
    }
    // ── Variante do teste A/B (fixa por lead) ──
    if (cfg.no_card) out.no_card = true;
    out.variant = cfg.ab === 'split' ? (h100((vid || email) + '|ab') < 50 ? 'A' : 'B') : cfg.ab;
    return out;
}

// Itens + total a partir das escolhas (nunca do valor que o app mandar)
function buildItems(r, sel) {
    const items = [];
    let main;
    if (r.cat === 'chats' && r.plans) {
        const k = sel.plan === 'vip' || sel.plan === 'prem' ? sel.plan : (r.sel || 'prem');
        const p = r.plans[k];
        main = { offer_id: p.offer_id, product_id: r.product_id, amount: p.price, name: p.name, days: p.days || null };
        if (sel.vit && r.vit && r.vit[k]) { main.amount = Math.round((p.price + r.vit[k]) * 100) / 100; main.lifetime = true; main.vit_extra = r.vit[k]; main.name += ' VITALÍCIO'; }
    } else {
        main = { offer_id: r.items[0].offer_id, product_id: r.product_id, amount: r.price, name: r.title, days: r.days || null };
        if (sel.vit && r.vit && r.vit.price) { main.amount = Math.round((r.price + r.vit.price) * 100) / 100; main.lifetime = true; main.vit_extra = r.vit.price; main.name += ' VITALÍCIO'; }
    }
    items.push(main);
    if (sel.bump && r.bump) items.push({ offer_id: r.bump.offer_id, product_id: r.bump.product_id, amount: r.bump.price, name: r.bump.name });
    const total = Math.round(items.reduce((s, i) => s + i.amount, 0) * 100) / 100;
    return { items, total };
}

// metadata da Stripe: "uuid:centavos[:L]|..." (L = vitalício)
// 3º campo: L = vitalício · D30 = vale 30 dias (prazo do painel)
const packItems = items => items.map(i => i.offer_id + ':' + Math.round(i.amount * 100) + (i.lifetime ? ':L' : (i.days > 0 ? ':D' + i.days : ''))).join('|');
function unpackItems(s) {
    return String(s || '').split('|').map(x => {
        const [k, c, l] = x.split(':');
        if (!k) return null; // nunca descarta item pago: código estranho vira venda órfã visível no painel
        return { offer_id: /^[0-9a-f-]{36}$/i.test(k) ? k.toLowerCase() : k, lookup_gateway: 'kirvano', amount: (parseInt(c, 10) || 0) / 100, lifetime: l === 'L', days: /^D\d+$/.test(l || '') ? parseInt(l.slice(1), 10) : null };
    }).filter(Boolean);
}

async function logEvent(e) {
    try {
        const _ptCfg = await getConfig().catch(() => null);
        await db.query(
            `INSERT INTO checkout_events (vid, email, cat, variant, product_id, step, amount, bump, vit, pi, bump_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
            [str(e.vid, 80) || null, str(e.email, 255).toLowerCase() || null, CATS.includes(e.cat) ? e.cat : 'catalogo',
             _ptCfg && ptArm(_ptCfg, e.cat, str(e.vid, 80) || str(e.email, 80)) ? 'P' : (e.variant === 'B' ? 'B' : 'A'), parseInt(e.product_id, 10) || null, str(e.step, 10),
             money(e.amount), !!e.bump, !!e.vit, e.pi ? str(e.pi, 80) : null,
             /^\d{1,9}@\d{1,5}(\.\d{1,2})?$/.test(String(e.bk || '')) ? String(e.bk) : null]);
    } catch (err) { logger.warn('[app-checkout] evento: ' + err.message); }
}

// Pagou: grava o "paid" com a mesma categoria/variante do "pix"
async function logPaid(pi) {
    try {
        await db.query(
            `INSERT INTO checkout_events (vid, email, cat, variant, product_id, step, amount, bump, vit, pi, bump_key)
             SELECT vid, email, cat, variant, product_id, 'paid', amount, bump, vit, pi, bump_key FROM checkout_events
              WHERE pi = $1 AND step = 'pix' LIMIT 1
             ON CONFLICT DO NOTHING`, [pi]);
    } catch (_) {}
}

async function report(from, to) {
    const { rows } = await db.reportQuery(
        `SELECT cat, variant,
                COUNT(DISTINCT COALESCE(vid, email)) FILTER (WHERE step = 'open') AS opens,
                COUNT(*) FILTER (WHERE step = 'pre_yes') AS pre_yes,
                COUNT(*) FILTER (WHERE step = 'pre_no') AS pre_no,
                COUNT(*) FILTER (WHERE step = 'pix') AS pix,
                COUNT(*) FILTER (WHERE step = 'paid') AS paid,
                COALESCE(SUM(amount) FILTER (WHERE step = 'paid'), 0) AS revenue,
                COUNT(*) FILTER (WHERE step = 'paid' AND bump) AS paid_bump,
                COUNT(*) FILTER (WHERE step = 'paid' AND vit) AS paid_vit,
                COUNT(*) FILTER (WHERE step = 'card') AS card
           FROM checkout_events
          WHERE created_at >= $1::date AND created_at < ($2::date + 1)
          GROUP BY cat, variant ORDER BY cat, variant`, [from, to]);
    return rows.map(r => {
        const n = k => parseInt(r[k], 10) || 0;
        const rev = parseFloat(r.revenue) || 0;
        return { cat: r.cat, variant: r.variant, opens: n('opens'), pre_yes: n('pre_yes'), pre_no: n('pre_no'), pix: n('pix'), paid: n('paid'),
                 revenue: rev, paid_bump: n('paid_bump'), paid_vit: n('paid_vit'), card: n('card'),
                 per_open: n('opens') ? Math.round(rev / n('opens') * 100) / 100 : 0,
                 ticket: n('paid') ? Math.round(rev / n('paid') * 100) / 100 : 0 };
    });
}

// TESTE DE CAIXINHAS: por categoria × caixinha vista (oferta@preço). "R$ da caixinha por quem viu" é o critério.
async function bumpReport(from, to) {
    const { rows } = await db.reportQuery(
        `SELECT e.cat, e.bump_key,
                COUNT(DISTINCT COALESCE(e.vid, e.email)) FILTER (WHERE e.step = 'open') AS opens,
                COUNT(*) FILTER (WHERE e.step = 'paid') AS paid,
                COUNT(*) FILTER (WHERE e.step = 'paid' AND e.bump) AS paid_bump,
                COALESCE(SUM(e.amount) FILTER (WHERE e.step = 'paid'), 0) AS revenue
           FROM checkout_events e
          WHERE e.created_at >= $1::date AND e.created_at < ($2::date + 1) AND e.bump_key IS NOT NULL
          GROUP BY e.cat, e.bump_key ORDER BY e.cat, e.bump_key`, [from, to]);
    const ids = [...new Set(rows.map(r => parseInt(r.bump_key, 10)).filter(Boolean))];
    const names = {};
    if (ids.length) {
        const { rows: os } = await db.reportQuery(
            `SELECT po.id, p.name FROM product_offers po JOIN products p ON p.id = po.product_id WHERE po.id = ANY($1::int[])`, [ids]);
        os.forEach(o => { names[o.id] = o.name; });
    }
    return rows.map(r => {
        const n = k => parseInt(r[k], 10) || 0;
        const [oid, pr] = String(r.bump_key).split('@');
        const price = parseFloat(pr) || 0, rev = parseFloat(r.revenue) || 0, opens = n('opens');
        const bumpRev = Math.round(n('paid_bump') * price * 100) / 100;
        return { cat: r.cat, key: r.bump_key, name: names[oid] || ('oferta ' + oid), price, opens, paid: n('paid'), paid_bump: n('paid_bump'),
                 bump_revenue: bumpRev, revenue: rev,
                 bump_per_open: opens ? Math.round(bumpRev / opens * 1000) / 1000 : 0,
                 per_open: opens ? Math.round(rev / opens * 100) / 100 : 0 };
    });
}

// PIX GERADO: o lead chegou a COPIAR o código? (evento pix_app_copy do mesmo e-mail até 30 min depois do Pix)
// Copiou e não pagou = travou no banco; nem copiou = desistiu antes.
async function copyReport(from, to) {
    const { rows } = await db.reportQuery(
        `WITH px AS (
             SELECT pi, LOWER(email) AS email, cat, created_at FROM checkout_events
              WHERE step = 'pix' AND email IS NOT NULL AND created_at >= $1::date AND created_at < ($2::date + 1)),
         cp AS (
             SELECT LOWER(customer_email) AS email, created_at FROM tracking_events
              WHERE event_type = 'pix_app_copy' AND customer_email IS NOT NULL
                AND created_at >= $1::date AND created_at < ($2::date + 2)),
         x AS (
             SELECT px.cat,
                    EXISTS (SELECT 1 FROM cp WHERE cp.email = px.email AND cp.created_at >= px.created_at AND cp.created_at < px.created_at + INTERVAL '30 minutes') AS copied,
                    EXISTS (SELECT 1 FROM checkout_events p WHERE p.pi = px.pi AND p.step = 'paid') AS paid
               FROM px)
         SELECT cat, COUNT(*)::int AS pix,
                COUNT(*) FILTER (WHERE copied)::int AS copied,
                COUNT(*) FILTER (WHERE copied AND paid)::int AS copied_paid,
                COUNT(*) FILTER (WHERE NOT copied)::int AS not_copied,
                COUNT(*) FILTER (WHERE NOT copied AND paid)::int AS not_copied_paid
           FROM x GROUP BY 1 ORDER BY 2 DESC`, [from, to]);
    return rows;
}

module.exports = { CATS, getConfig, saveConfig, resolve, buildItems, packItems, unpackItems, logEvent, logPaid, report, bumpReport, copyReport, uuidOf };
