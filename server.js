/**
 * =============================================================================
 * server.js — Servidor principal
 * =============================================================================
 *
 * AREA DE MEMBROS 2.0
 *
 * Stack: Node.js + Express + PostgreSQL
 *
 * Fase 0 entrega:
 *   - Servidor rodando
 *   - Conexão com banco
 *   - Health check
 *   - Login admin funcional
 *   - Bloqueio desktop (só em produção)
 *   - Estrutura preparada pras próximas fases
 *
 * =============================================================================
 */

// Carrega variáveis de ambiente do arquivo .env (em dev)
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const path = require('path');

const { logger } = require('./lib/logger');
const { deviceCheckMiddleware } = require('./lib/device-check');
const { apiLimiter } = require('./lib/rate-limit');
const db = require('./db');


// ----------------------------------------------------------------------------
// Validação de variáveis de ambiente obrigatórias
// ----------------------------------------------------------------------------

// Defaults auto-gerados — mas PERSISTIDOS em arquivo (uploads/.secrets.json)
// pra sobreviver entre restarts. Senão tokens dos clientes virariam inválidos
// a cada deploy (UX horrível: cliente precisa relogar toda hora).
const crypto = require('crypto');
const fsLocal = require('fs');
function autoSecret(len) { return crypto.randomBytes(len).toString('hex'); }

if (!process.env.DATABASE_URL) {
    logger.error('DATABASE_URL é obrigatória. Configure a conexão Postgres nas env vars.');
    process.exit(1);
}

// Carrega/cria secrets persistidos em /app/uploads/.secrets.json
const SECRETS_FILE = path.join(__dirname, 'uploads', '.secrets.json');
let persistedSecrets = {};
try {
    if (fsLocal.existsSync(SECRETS_FILE)) {
        persistedSecrets = JSON.parse(fsLocal.readFileSync(SECRETS_FILE, 'utf8'));
    }
} catch (e) {
    logger.warn('Erro lendo .secrets.json:', e.message);
}

function persistSecrets() {
    try {
        const dir = path.dirname(SECRETS_FILE);
        if (!fsLocal.existsSync(dir)) fsLocal.mkdirSync(dir, { recursive: true });
        fsLocal.writeFileSync(SECRETS_FILE, JSON.stringify(persistedSecrets, null, 2), { mode: 0o600 });
    } catch (e) {
        logger.warn('Erro salvando .secrets.json:', e.message);
    }
}

let secretsChanged = false;

// PRECEDÊNCIA: se JWT_SECRET vier da env var (EasyPanel) e for forte,
// ela MANDA — ignora o arquivo persistido e a auto-geração. Isso garante
// que o secret seja estável entre restarts/réplicas/redeploys e que os
// tokens de 90 dias dos clientes não invalidem. O fallback persistido +
// auto-gerado continua existindo só pra ambiente sem a env var setada.
if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32) {
    logger.info('JWT_SECRET definido via env var — usando (precedência sobre arquivo/auto-gerado).');
} else {
    if (process.env.JWT_SECRET) {
        logger.warn(`JWT_SECRET da env var é fraco (${process.env.JWT_SECRET.length} chars, mínimo 32) — ignorando e usando fallback.`);
    }
    if (persistedSecrets.JWT_SECRET && persistedSecrets.JWT_SECRET.length >= 32) {
        process.env.JWT_SECRET = persistedSecrets.JWT_SECRET;
        logger.info('JWT_SECRET carregado do arquivo persistido.');
    } else {
        process.env.JWT_SECRET = autoSecret(32);
        persistedSecrets.JWT_SECRET = process.env.JWT_SECRET;
        secretsChanged = true;
        logger.warn('JWT_SECRET gerado novo e persistido em uploads/.secrets.json — defina JWT_SECRET na env do EasyPanel pra estabilidade.');
    }
}
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 16) {
    if (persistedSecrets.SESSION_SECRET) {
        process.env.SESSION_SECRET = persistedSecrets.SESSION_SECRET;
    } else {
        process.env.SESSION_SECRET = autoSecret(32);
        persistedSecrets.SESSION_SECRET = process.env.SESSION_SECRET;
        secretsChanged = true;
    }
}
if (!process.env.DESKTOP_ACCESS_KEY) {
    if (persistedSecrets.DESKTOP_ACCESS_KEY) {
        process.env.DESKTOP_ACCESS_KEY = persistedSecrets.DESKTOP_ACCESS_KEY;
    } else {
        process.env.DESKTOP_ACCESS_KEY = autoSecret(24);
        persistedSecrets.DESKTOP_ACCESS_KEY = process.env.DESKTOP_ACCESS_KEY;
        secretsChanged = true;
    }
}
if (secretsChanged) persistSecrets();

if (!process.env.ADMIN_USERNAME) {
    process.env.ADMIN_USERNAME = 'admin';
    logger.warn('ADMIN_USERNAME não definido — usando default "admin".');
}
if (!process.env.ADMIN_INITIAL_PASSWORD || process.env.ADMIN_INITIAL_PASSWORD.length < 8) {
    process.env.ADMIN_INITIAL_PASSWORD = 'admin12345';
    logger.warn('ADMIN_INITIAL_PASSWORD não definido — usando default "admin12345". TROQUE depois do primeiro login!');
}


// ----------------------------------------------------------------------------
// Criação do app Express
// ----------------------------------------------------------------------------

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const isProduction = process.env.NODE_ENV === 'production';


// ----------------------------------------------------------------------------
// Proxy trust (importante pro EasyPanel que usa reverse proxy)
// ----------------------------------------------------------------------------

app.set('trust proxy', 1);


// ----------------------------------------------------------------------------
// Middlewares de segurança e performance
// ----------------------------------------------------------------------------

// DOMÍNIO DE PAGAMENTO (lib/pay-page.js): antes de TUDO — pedido pra ele nunca chega no app
app.use(require('./lib/pay-page').middleware);

// Helmet — headers de segurança HTTP
app.use(helmet({
    contentSecurityPolicy: false, // configurado manualmente mais adiante
    crossOriginEmbedderPolicy: false, // atrapalha vídeos/iframes
    // Default do helmet eh "no-referrer" — mata a integracao com Bunny Stream
    // (Bunny exige referer dos allowed domains pra liberar HLS). Trocando pra
    // "strict-origin-when-cross-origin" o browser manda so o origin (sem path)
    // em requests cross-origin: o Bunny ve "https://m.membrosvips.com" e
    // libera. Em mesma origem, manda URL completa (comportamento normal).
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));

// Compressão gzip/brotli
app.use(compression());

// Cookies
app.use(cookieParser(process.env.SESSION_SECRET));

// Parse de JSON (com limite de tamanho pra evitar abuse)
// 4mb: o import da agenda dos grupos pode trazer a semana inteira num arquivo
app.use(express.json({
    limit: '4mb',
    // A assinatura da Stripe é calculada sobre o corpo original, byte a byte.
    verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/webhook/stripe')) req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));


// ----------------------------------------------------------------------------
// Logging de requisições
// ----------------------------------------------------------------------------

app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        // originalUrl: no 'finish' o req.path já vem SEM o prefixo do router
        // (ex.: '/chats' em vez de '/api/user/chats') — o alarme ignorava tudo
        try { require('./lib/ops-monitor').record(String(req.originalUrl || '').split('?')[0], res.statusCode, duration); } catch (_) {}
        const level = res.statusCode >= 500 ? 'error' 
                    : res.statusCode >= 400 ? 'warn' 
                    : 'debug';
        logger[level](`${req.method} ${req.path} ${res.statusCode} (${duration}ms)`);
    });
    next();
});


// ----------------------------------------------------------------------------
// Headers anti-cache pra rotas dinâmicas
// ----------------------------------------------------------------------------

app.use((req, res, next) => {
    // API e webhooks: nunca cachear
    if (req.path.startsWith('/api/') || req.path.startsWith('/webhook/')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Pragma', 'no-cache');
    }
    next();
});


// ----------------------------------------------------------------------------
// Device check (bloqueia desktop em produção)
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Cartão com FOTO do convite da roleta (/?convite=CODIGO).
// O robô do WhatsApp/Facebook/Telegram que busca a prévia do link parece um
// computador → a trava anti-desktop daria o 503 falso e o cartão sairia sem
// foto. Para ESSES robôs, e só em /?convite=, entregamos uma página mínima com
// as etiquetas og:* (foto/título/texto do painel) — sem nada do app.
// Pessoas de verdade seguem o fluxo normal (app.html com as etiquetas também).
// ----------------------------------------------------------------------------
const PREVIEW_BOT_RE = /WhatsApp|facebookexternalhit|facebookcatalog|Facebot|TelegramBot|Twitterbot|Slackbot|Discordbot|LinkedInBot|SkypeUriPreview|Applebot|redditbot|Google-PageRenderer/i;
let _inviteCfgCache = { at: 0, cfg: null };
async function inviteCardCfg() {
    if (_inviteCfgCache.cfg && Date.now() - _inviteCfgCache.at < 60000) return _inviteCfgCache.cfg;
    const cfg = await require('./routes/user-roulette').loadConfig();
    _inviteCfgCache = { at: Date.now(), cfg };
    return cfg;
}
function escAttr(v) {
    return String(v || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
// Convite de quem comprou: &k=g<id> troca título/foto pelo nome e capa do grupo; &k=c usa o cartão da chamada.
function inviteKind(req) {
    const k = String(req.query.k || '');
    return /^(c|g\d{1,6})$/.test(k) ? k : '';
}
const _inviteCards = new Map();
async function inviteCardFor(req) {
    const cfg = await inviteCardCfg();
    const k = inviteKind(req);
    if (k[0] !== 'g') return cfg;
    const hit = _inviteCards.get(k);
    if (hit && Date.now() - hit.at < 60000) return hit.cfg;
    let out = cfg;
    try {
        const c = await require('./routes/user-roulette').inviteGroupCard(parseInt(k.slice(1), 10), req);
        if (c) out = Object.assign({}, cfg, { share_title: String(c.title).slice(0, 80), share_desc: 'Clique pra entrar.', share_image: /^https:\/\//.test(String(c.image || '')) ? c.image : cfg.share_image });
    } catch (_) {}
    _inviteCards.set(k, { at: Date.now(), cfg: out });
    return out;
}
function inviteUrl(req) {
    const k = inviteKind(req);
    return 'https://' + req.get('host') + '/?convite=' + encodeURIComponent(String(req.query.convite).slice(0, 40)) + (k ? '&k=' + k : '');
}
function inviteOgTags(cfg, url) {
    const t = escAttr(cfg.share_title), d = escAttr(cfg.share_desc), i = escAttr(cfg.share_image), u = escAttr(url);
    return `<meta property="og:type" content="website">`
        + `<meta property="og:url" content="${u}">`
        + `<meta property="og:title" content="${t}">`
        + `<meta property="og:description" content="${d}">`
        + `<meta property="og:image" content="${i}">`
        + `<meta property="og:image:secure_url" content="${i}">`
        + `<meta name="twitter:card" content="summary_large_image">`;
}
// app.html em memória (relido só se o arquivo mudar) — o link de convite
// pode viralizar no pico; ler 1,2 MB do disco a cada visita travaria o servidor.
let _appHtml = { mtime: 0, html: '' };
function appHtmlCached() {
    const f = path.join(__dirname, 'public/app.html');
    const m = fsLocal.statSync(f).mtimeMs;
    if (m !== _appHtml.mtime) _appHtml = { mtime: m, html: fsLocal.readFileSync(f, 'utf8') };
    return _appHtml.html;
}
app.get('/', async (req, res, next) => {
    if (!req.query.convite || !PREVIEW_BOT_RE.test(req.headers['user-agent'] || '')) return next();
    try {
        const cfg = await inviteCardFor(req);
        const url = inviteUrl(req);
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${escAttr(cfg.share_title)}</title><meta name="robots" content="noindex,nofollow">${inviteOgTags(cfg, url)}</head><body></body></html>`);
    } catch (err) {
        logger.warn('[convite] cartão falhou:', err.message);
        return next();
    }
});

app.use(deviceCheckMiddleware);


// ----------------------------------------------------------------------------
// Rotas
// ----------------------------------------------------------------------------

// Health check (sem rate limit, usado por monitoring)
app.use('/health', require('./routes/health'));

// Webhooks (fora do apiLimiter pra evitar conflito)
app.use('/webhook', require('./routes/webhooks'));

// API routes (com rate limit)
app.use('/api', apiLimiter);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/admin', require('./routes/admin-dashboard'));
app.use('/api/admin/products', require('./routes/admin-products'));
app.use('/api/admin', require('./routes/admin-access'));
// Armazenamento genérico de configs (gamification_config): app_config, login_config,
// reviews_list, home_layout, live_notifications, flash_offers, etc. — não é só gamificação.
app.use('/api/admin/gamification', require('./routes/admin-gamification'));
app.use('/api/admin/roulette', require('./routes/admin-roulette'));
app.use('/api/admin/notifications', require('./routes/admin-notifications'));
app.use('/api/admin/home', require('./routes/admin-home'));
app.use('/api/admin/upload', require('./routes/admin-upload'));
app.use('/api/admin/tracking', require('./routes/admin-tracking'));
app.use('/api/admin/push', require('./routes/admin-push'));
app.use('/api/admin/calls', require('./routes/admin-calls'));
app.use('/api/admin/funnels', require('./routes/admin-funnels'));
app.use('/api/admin/quiz', require('./routes/admin-quiz'));
app.use('/api/quiz', require('./routes/quiz'));
app.use('/api/admin/recall-messages', require('./routes/admin-recall'));
app.use('/api/admin/preview-emails', require('./routes/admin-preview'));
app.use('/api/admin/gifts', require('./routes/admin-gifts'));
app.use('/api/admin/gift-campaigns', require('./routes/admin-gift-campaigns'));
app.use('/api/admin/sales-analytics', require('./routes/admin-sales-analytics'));
app.use('/api/admin/engagement', require('./routes/admin-engagement'));
app.use('/api/admin/chats', require('./routes/admin-chats'));
app.use('/api/admin/groups', require('./routes/admin-groups'));
app.use('/api/admin/explore', require('./routes/admin-explore'));
// Pares Kirvano→Stripe que o app pode usar (vazio = tudo na Kirvano). Sem login.
app.get('/api/user/gateway-links', async (_req, res) => {
    let ck = false;
    try { ck = (await require('./lib/app-checkout').getConfig()).mode !== 'off' && !!(await require('./lib/stripe-pix').getKey()); } catch (_) {}
    try { res.json({ links: await require('./lib/gateway-split').publicLinks(), ck }); }
    catch (_) { res.json({ links: [], ck }); }
});
app.use('/api/user', require('./routes/user-stripe-pix'));
app.use('/api/user', require('./routes/user-chats'));
app.use('/api/user', require('./routes/user-groups'));
app.use('/api/user', require('./routes/user'));
app.use('/api/user', require('./routes/user-lives'));
app.use('/api/user', require('./routes/user-roulette'));
app.use('/api/user', require('./routes/user-meta'));
app.use('/api/user', require('./routes/user-discount'));
app.use('/api/user', require('./routes/user-encounters'));


// ----------------------------------------------------------------------------
// Arquivos estáticos
// ----------------------------------------------------------------------------

app.use('/assets', express.static(path.join(__dirname, 'public/assets'), {
    maxAge: isProduction ? '7d' : 0,
    etag: true,
}));

// Vendor libs (hls.js etc) — versionado pelo nome do arquivo, cache agressivo.
// Servir do nosso domínio (sem CDN externo) evita ban / instabilidade de terceiro
// e melhora privacidade do cliente.
app.use('/vendor', express.static(path.join(__dirname, 'public/vendor'), {
    maxAge: '365d',
    etag: true,
    immutable: true,
}));

// Uploads (imagens enviadas via admin → resize com sharp → /uploads/<preset>/<file>.webp)
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    // Nome do arquivo é único e imutável (timestamp + hash). Cache agressivo é seguro
    // e independe de NODE_ENV — evita o cache morrer se a env var faltar no deploy.
    maxAge: '365d',
    etag: true,
    immutable: true,
}));

// PWA: manifest e service worker (servidos da raiz)
app.get('/manifest.json', (req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json');
    // no-cache (revalida sempre): mudanças de ícone/manifest propagam na hora,
    // sem ficar preso 1h no cache do navegador/CDN.
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'public/manifest.json'));
});

app.get('/sw.js', (req, res) => {
    try {
        const fs = require('fs');
        const swPath = path.join(__dirname, 'public/sw.js');
        const appPath = path.join(__dirname, 'public/app.html');
        const swMtime = fs.statSync(swPath).mtimeMs;
        const appMtime = fs.existsSync(appPath) ? fs.statSync(appPath).mtimeMs : swMtime;
        const build = Math.floor(Math.max(swMtime, appMtime)).toString(36);
        const source = fs.readFileSync(swPath, 'utf8').replace(/__BUILD__/g, build);
        res.setHeader('Content-Type', 'application/javascript');
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Cache-Control', 'no-store');
        res.send(source);
    } catch (err) {
        res.status(500).send('// sw error');
    }
});

// Versão do build (mtime dos HTMLs). O painel admin consulta isso pra avisar
// "tem versão nova — recarregue" quando a aba ficou aberta através de um deploy.
app.get('/build.json', (req, res) => {
    try {
        const fs = require('fs');
        let m = 0;
        for (const f of ['public/app.html', 'public/admin.html']) {
            const p = path.join(__dirname, f);
            if (fs.existsSync(p)) m = Math.max(m, fs.statSync(p).mtimeMs);
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ build: Math.floor(m).toString(36) });
    } catch (e) {
        res.json({ build: '0' });
    }
});


// ----------------------------------------------------------------------------
// HTML principal (Fase 0 — tela de status; Fase 3 — app Netflix)
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// HTML principal
// Cliente → m.membrosvips.com/       (app cinematográfico)
// Interno → m.membrosvips.com/ops    (tela de status do servidor)
// Admin   → m.membrosvips.com/admin  (painel administrativo)
// ----------------------------------------------------------------------------

// App cliente (tela principal — login email-only, catálogo, acervo)
app.get('/', async (req, res) => {
    // no-cache (SEM no-store): o celular SEMPRE confere com o servidor se o
    // app mudou, mas quando não mudou recebe só um "igual" (304) em vez de
    // baixar ~1 MB de novo a cada abertura. Deploy novo = arquivo novo na hora.
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    // Link de convite aberto por gente (ou pela folha de compartilhar do
    // celular, que busca a prévia com cara de navegador): mesmo app, com as
    // etiquetas do cartão com foto no <head>.
    if (req.query.convite) {
        try {
            const cfg = await inviteCardFor(req);
            const url = inviteUrl(req);
            // Convidado SEM conta (nem e-mail): entra no app como o lead do funil
            // (sem tela de login) pelo funil automático 'convite-roleta' — cai na
            // aba Grupos, vê o popup do giro grátis e o e-mail é pedido no GIRAR.
            try {
                let hasUser = false;
                try {
                    const { verifyUserToken, USER_COOKIE_NAME } = require('./lib/user-auth');
                    const tok = req.cookies?.[USER_COOKIE_NAME];
                    if (tok) { const v = verifyUserToken(tok); hasUser = !!(v && v.valid && !v.anonymous); }
                } catch (_) {}
                if (!hasUser) {
                    const { rows } = await require('./db').query(
                        `SELECT 1 FROM funnels WHERE slug = 'convite-roleta' AND active = true LIMIT 1`);
                    if (rows.length) res.cookie('mv_funnel', 'convite-roleta', { maxAge: 7*24*60*60*1000, path: '/', httpOnly: false, sameSite: 'lax' });
                }
            } catch (_) {}
            const html = appHtmlCached().replace(/<meta charset="UTF-8">/i, (m) => m + inviteOgTags(cfg, url));
            return res.type('html').send(html);
        } catch (err) {
            logger.warn('[convite] og no app falhou:', err.message);
        }
    }
    res.sendFile(path.join(__dirname, 'public/app.html'));
});

// Rota de fun\u00edl \u2014 serve o app.html normal, mas seta cookie de "preview".
// O frontend detecta o cookie, faz login an\u00f4nimo autom\u00e1tico e mostra o app
// completo como preview. Qualquer a\u00e7\u00e3o real abre modal de login por cima.
app.get('/f/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 80);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // Só seta o cookie se o funil EXISTE e está ATIVO — slug aleatório não
    // liga o modo funil (antes qualquer /f/qualquercoisa ligava).
    // ⚠️ E NUNCA pra lead JÁ IDENTIFICADO (e-mail real no member_token): o
    // endereço fica em /f/slug pra sempre, e re-armar o modo funil a cada F5
    // re-anonimizava o lead — perdia o login e o roteiro repetia (bug grave).
    if (slug) {
        try {
            let identified = false;
            try {
                const { verifyUserToken, USER_COOKIE_NAME } = require('./lib/user-auth');
                const tok = req.cookies?.[USER_COOKIE_NAME];
                if (tok) {
                    const v = verifyUserToken(tok);
                    identified = !!(v && v.valid && !v.anonymous);
                }
            } catch (_) {}
            if (!identified) {
                const db = require('./db');
                const { rows } = await db.query(
                    `SELECT 1 FROM funnels WHERE slug = $1 AND active = true LIMIT 1`, [slug]
                );
                if (rows.length) {
                    res.cookie('mv_funnel', slug, { maxAge: 7*24*60*60*1000, path: '/', httpOnly: false, sameSite: 'lax' });
                }
            } else {
                // identificado: garante que o modo funil não re-liga
                res.clearCookie('mv_funnel', { path: '/' });
            }
        } catch (_) { /* banco fora: serve o app sem modo funil */ }
    }
    res.sendFile(path.join(__dirname, 'public/app.html'));
});

// PRESSEL — /p/:slug (página de pré-venda OPCIONAL do funil, pra anúncio).
// Página estática ultraleve com visual de app de conversas (modelos reais do
// banco). NADA acontece sozinho — sem redirect automático nem timer: o crawler
// do Meta vê só uma página parada. No TOQUE do lead (gesto), o Android abre o
// funil /f/:slug no Chrome via intent:// (fallback: navegação normal); iOS e
// desktop navegam direto. UTMs/fbclid da URL são repassados pro /f/.
app.get('/p/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 80);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    try {
        const db = require('./db');
        const { rows: f } = await db.query(
            `SELECT id, slug, pressel_config FROM funnels
             WHERE slug = $1 AND active = true AND pressel_enabled = true LIMIT 1`, [slug]
        );
        // pressel desligada/funil inexistente → cai no funil direto (não perde o lead)
        if (!f.length) return res.redirect(302, '/f/' + slug + qs);
        const cfg = f[0].pressel_config || {};
        // modo 'groups': prévia da LISTA DE GRUPOS (funil entry_type group_list
        // leva pra aba de grupos); padrão continua a prévia de conversas
        const mode = cfg.mode === 'groups' ? 'groups' : 'chats';
        // COMPLIANCE META: a pressel é escaneada pelo robô do Facebook. Fotos
        // podem ser bloqueadas e nomes "quentes" (safadas, putaria, nudes,
        // sexo, corno, +18...) queimam a conta de anúncio. Então SÓ NA PRESSEL:
        // troca a foto pela inicial (avatar_url = null) e limpa o nome. O app
        // continua com foto e nome originais.
        // nomes limpos por palavra-chave (versão "de anúncio" — nada que o robô
        // do Meta pegue). Cai no sanitizador genérico se não casar nenhuma.
        const SOFT_MAP = [
            [/corn/i, 'Grupinho Discreto'], [/nude/i, 'Galeria Privada'],
            [/putaria/i, 'Movimento 24H'], [/crente/i, 'Grupo da Fé'],
            [/vizinha/i, 'Vizinhas Próximas'], [/encontro/i, 'Encontros'],
            [/novinha/i, 'Novinhas'], [/casada/i, 'Clube das Casadas'],
        ];
        const HOT = /\b(safad\w*|putaria|nudes?|sexo|corn\w*|xota|buceta|gozo|piroca|\+?18\+?|xxx|porn\w*|puta|vadia|pelada?s?)\b/gi;
        const ORPHAN = /^(dos?|das?|de|e|&|\+|da|do)$/i;
        const softName = (n) => {
            const raw = String(n || '');
            for (const [re, out] of SOFT_MAP) if (re.test(raw)) return out;
            let x = raw.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}️]/gu, ' ');
            x = x.replace(HOT, ' ').replace(/[·\-–—|&+]+/g, ' ');
            let words = x.split(/\s+/).filter(Boolean);
            while (words.length && ORPHAN.test(words[words.length - 1])) words.pop();
            while (words.length && ORPHAN.test(words[0])) words.shift();
            x = words.map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
            return x || 'Grupo';
        };
        const clean = (r) => Object.assign({}, r, { name: softName(r.name), avatar_url: null });
        let chats = [], groups = [];
        if (mode === 'groups') {
            const { rows } = await db.query(
                `SELECT id, name, avatar_url, is_free, members_count, online_count
                 FROM groups WHERE active = true ORDER BY display_order, id LIMIT 14`
            );
            // SÓ na pressel de GRUPOS: foto vira inicial + nome suavizado (as
            // fotos/nomes dos grupos podem queimar a conta de anúncio).
            groups = rows.map(clean);
        } else {
            const { rows } = await db.query(
                `SELECT id, name, avatar_url, status_label, show_online
                 FROM chats WHERE active = true ORDER BY display_order, id LIMIT 14`
            );
            // pressel de CONVERSAS fica como estava: foto e nome originais.
            chats = rows;
        }
        // métrica: visita da pressel (não bloqueia a resposta)
        db.query(
            `INSERT INTO tracking_events (event_type, metadata) VALUES ('pressel_view', $1::jsonb)`,
            [JSON.stringify({ funnel_slug: slug, mode, ua: String(req.headers['user-agent'] || '').slice(0, 300) })]
        ).catch(() => {});
        const fs = require('fs');
        let html = fs.readFileSync(path.join(__dirname, 'public/pressel.html'), 'utf8');
        // Pixel Meta (só a parte pública — id + eventos; o token nunca sai)
        let metaPixel = null;
        try { metaPixel = await require('./lib/meta-pixel').publicMetaConfig(); } catch (_) {}
        const data = { slug, mode, chats, groups, config: cfg, meta_pixel: metaPixel };
        html = html.replace('__PRESSEL_DATA__', JSON.stringify(data).replace(/</g, '\\u003c'));
        return res.send(html);
    } catch (e) {
        return res.redirect(302, '/f/' + slug + qs);
    }
});

// QUIZ DE ENTRADA — /q/:slug (pressel elaborada em formato de quiz).
// Página estática ultraleve: perguntas visuais montadas no painel, resultado
// com a {cidade} do lead (geo por IP), e o CTA final cai no link de funil
// existente (/f/slug). Igual à pressel: nada acontece sozinho — o crawler do
// Meta vê a pergunta 1 discreta (sem foto) parada.
app.get('/q/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 80);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    try {
        const db = require('./db');
        const { rows } = await db.query(
            `SELECT slug, config FROM quizzes WHERE slug = $1 AND active = true LIMIT 1`, [slug]
        );
        if (!rows.length) return res.redirect(302, '/');
        // cidade por IP (mesmo motor da {cidade} dos grupos/chat)
        const ip = (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())
            || req.headers['x-real-ip'] || req.ip || '';
        let city = null;
        try { city = require('./lib/geo').resolveCity(ip); } catch (_) {}
        // métrica: visita do quiz (não bloqueia a resposta)
        db.query(
            `INSERT INTO tracking_events (event_type, metadata) VALUES ('quiz_view', $1::jsonb)`,
            [JSON.stringify({ quiz: slug, ip: (ip || '').slice(0, 45) || null })]
        ).catch(() => {});
        let metaPixel = null;
        try { metaPixel = await require('./lib/meta-pixel').publicMetaConfig(); } catch (_) {}
        const data = { slug, config: rows[0].config || {}, city, meta_pixel: metaPixel };
        const fs = require('fs');
        let html = fs.readFileSync(path.join(__dirname, 'public/quiz.html'), 'utf8');
        html = html.replace('__QUIZ_DATA__', JSON.stringify(data).replace(/</g, '\\u003c'));
        return res.send(html);
    } catch (e) {
        return res.redirect(302, '/');
    }
});

// Páginas legais (exigência do Meta pra página de anúncio: política + termos).
// Isentas da trava anti-desktop no device-check — são só texto institucional.
app.get('/privacidade', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/privacidade.html'));
});
app.get('/termos', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/termos.html'));
});

// /app mantido como alias (compatibilidade com links antigos)
app.get('/app', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'public/app.html'));
});

// Tela de status do servidor (interna — só pra você monitorar)
app.get('/ops', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.sendFile(path.join(__dirname, 'public/index.html'));
});

// CHAT LAB — página de teste isolada do chat estilo WhatsApp (Fase 1).
// Depois dos testes a experiência vira aba dentro do app principal.
app.get('/chat-lab', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(__dirname, 'public/chat-lab.html'));
});

// Painel admin (na Fase 4 vai ficar em subdomínio separado,
// por enquanto acessa via /admin em desenvolvimento)
app.get('/admin', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(__dirname, 'public/admin.html'));
});


// ----------------------------------------------------------------------------
// 404 handler
// ----------------------------------------------------------------------------

app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/webhook/')) {
        return res.status(404).json({ success: false, error: 'Not found' });
    }
    res.status(404).send('Not found');
});


// ----------------------------------------------------------------------------
// Error handler global
// ----------------------------------------------------------------------------

app.use((err, req, res, next) => {
    logger.error('Erro não tratado:', err);
    
    if (req.path.startsWith('/api/') || req.path.startsWith('/webhook/')) {
        return res.status(500).json({ 
            success: false, 
            error: 'Erro interno do servidor' 
        });
    }
    
    res.status(500).send('Erro interno do servidor');
});


// ----------------------------------------------------------------------------
// Inicialização
// ----------------------------------------------------------------------------

// Auto-migrations idempotentes (ALTER/CREATE TABLE IF NOT EXISTS) rodam
// ANTES do app.listen — o servidor só aceita tráfego depois que o schema
// está consistente. Evita janela onde requisições batem no banco enquanto
// um ALTER TABLE ainda segura lock (gerava timeout → 500 → falso "deslogado").
let server;
(async () => {
    try {
        const { runMigrations } = require('./lib/migrations');
        await runMigrations();
    } catch (err) {
        // ensureBaseSchema falhar = banco inutilizável: aborta o boot em vez
        // de subir meio-quebrado. As migrations incrementais individuais já
        // são tolerantes a falha dentro do runMigrations (só logam warn).
        logger.error('Auto-migrations falhou de forma fatal — abortando boot:', err.message);
        process.exit(1);
    }

    // Regulariza compras Premium antigas (selo + extras) — idempotente, não
    // bloqueia o boot (roda em paralelo ao listen).
    try {
        const { backfillPremiumAccesses } = require('./lib/sales-processor');
        backfillPremiumAccesses().catch(() => {});
    } catch (_) {}

    server = app.listen(PORT, () => {
        logger.info('============================================');
        logger.info(`Area de Membros 2.0 - Fase 0`);
        logger.info(`Servidor ouvindo na porta ${PORT}`);
        logger.info(`Ambiente: ${process.env.NODE_ENV || 'development'}`);
        logger.info(`Node.js: ${process.version}`);
        logger.info('============================================');
    });

    // Índices pesados do painel: em segundo plano, sem segurar o boot nem o app
    try {
        const { runBackgroundIndexes } = require('./lib/migrations');
        setTimeout(() => runBackgroundIndexes().catch(() => {}), 15000);
    } catch (_) {}

    // Worker de push agendado do funil (envia mesmo com o app do cliente fechado)
    try {
        try { require('./lib/ops-monitor').start(); } catch (err) { logger.warn('ops-monitor não iniciou: ' + err.message); }
        try { require('./lib/ops-profile').start(); } catch (err) { logger.warn('ops-profile não iniciou: ' + err.message); }
        const { startPushWorker } = require('./lib/push-worker');
        startPushWorker();
    } catch (err) {
        logger.warn('push-worker não iniciou: ' + err.message);
    }

    // Worker do chat: retoma roteiros em delay (app fechado) + push de mensagem
    try {
        const { startChatWorker } = require('./lib/chat-worker');
        startChatWorker();
    } catch (err) {
        logger.warn('chat-worker não iniciou: ' + err.message);
    }

    // GRUPOS v4: o group-worker foi aposentado — a timeline compartilhada é
    // COMPUTADA na leitura (agenda × relógio), não materializada por lead.

    server.on('error', (err) => {
        logger.error('Falha ao abrir a porta HTTP:', err.message);
        process.exit(1);
    });
})();


// ----------------------------------------------------------------------------
// Shutdown graceful
// ----------------------------------------------------------------------------

async function shutdown(signal) {
    logger.info(`\nRecebido ${signal}. Fechando servidor...`);

    // server pode ainda não existir se o sinal chegar durante as migrations
    // (boot em andamento). Nesse caso fecha só o banco e sai.
    if (!server) {
        await db.close();
        return process.exit(0);
    }

    server.close(async () => {
        logger.info('HTTP server fechado');
        await db.close();
        logger.info('Banco de dados fechado');
        process.exit(0);
    });
    
    // Força saída se demorar demais
    setTimeout(() => {
        logger.error('Forçando saída após timeout');
        process.exit(1);
    }, 10000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
    logger.error('uncaughtException:', err);
    shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
    logger.error('unhandledRejection:', reason);
});
