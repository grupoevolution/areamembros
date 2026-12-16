/**
 * lib/pay-page.js — PÁGINA DO PIX EM DOMÍNIO DE PAGAMENTO PRÓPRIO (15/12)
 *
 * O Facebook bloqueou o site do app como "fonte de dados": todo evento com o
 * endereço dele é descartado. Aqui o TRECHO DO PIX do popup (código, copiar,
 * passos, aviso) passa a ser servido por um domínio só de pagamento, dentro de
 * um quadro no MESMO popup. Quem exibiu o Pix foi essa página → o evento sai
 * com o endereço dela (navegador + servidor, mesmo event_id).
 *
 * Regras: o domínio de pagamento serve SÓ estas rotas (resto = 404); o endereço
 * do evento é sempre o da página que realmente exibiu o Pix daquele pedido;
 * tudo atrás da chave system_settings.pay_page { on, host, pct }; se o quadro
 * falhar, o popup segue com a tela do próprio app.
 */
const crypto = require('crypto');
const db = require('../db');
const { logger } = require('./logger');

const SECRET = () => String(process.env.SESSION_SECRET || 'dev-secret') + '|pixpg';
const isLocal = h => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(h || ''));
const scheme = h => (isLocal(h) ? 'http://' : 'https://');
const cleanHost = h => String(h || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').slice(0, 120);

let _cfg = { at: 0, val: null };
let _loading = null;
async function loadCfg() {
    if (_cfg.val && Date.now() - _cfg.at < 30000) return _cfg.val;
    if (_loading) return _loading;
    _loading = (async () => {
        try {
            const { rows: [r] } = await db.query(`SELECT value FROM system_settings WHERE key = 'pay_page'`);
            const v = (r && r.value && typeof r.value === 'object') ? r.value : {};
            const pct = parseInt(v.pct, 10);
            _cfg = { at: Date.now(), val: { on: v.on === true, host: cleanHost(v.host), pct: pct >= 0 && pct <= 100 ? pct : 100 } };
        } catch (err) {
            // sem leitura: mantém o que já sabia (nunca "esquece" o domínio de pagamento)
            if (!_cfg.val) return { on: false, host: '', pct: 0, unknown: true };
            _cfg.at = Date.now() - 20000;
        } finally { _loading = null; }
        return _cfg.val;
    })();
    return _loading;
}
function invalidate() { _cfg.at = 0; }

function sign(pi, exp) {
    const e = Number(exp).toString(36);
    return e + '.' + crypto.createHmac('sha256', SECRET()).update('pixpg|' + pi + '|' + e).digest('hex').slice(0, 32);
}
function verify(pi, k) {
    const m = String(k || '').match(/^([0-9a-z]{1,12})\.([0-9a-f]{32})$/);
    if (!m) return false;
    if (parseInt(m[1], 36) < Date.now() / 1000) return false;
    const good = sign(pi, parseInt(m[1], 36));
    try { return crypto.timingSafeEqual(Buffer.from(good), Buffer.from(k)); } catch (_) { return false; }
}
const pageUrl = (host, pi) => scheme(host) + host + '/p/' + pi;

/** Pix gerado: este lead usa a página? Guarda o pedido e devolve o endereço do quadro (ou null). */
async function register({ pi, email, vid, appHost, expiresAt, value, name }) {
    try {
        const cfg = await loadCfg();
        if (!cfg.on || !cfg.host || !pi) return null;
        const h = parseInt(crypto.createHash('md5').update(String(vid || email || pi)).digest('hex').slice(0, 6), 16) % 100;
        if (h >= cfg.pct) return null;
        const exp = (Number(expiresAt) || Math.floor(Date.now() / 1000) + 900) + 7200;
        await db.query(
            `INSERT INTO pay_page_orders (pi, email, vid, origin, host, value, name, exp)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (pi) DO NOTHING`,
            [pi, String(email || '').toLowerCase().slice(0, 255), String(vid || '').slice(0, 80) || null,
             scheme(appHost) + cleanHost(appHost), cfg.host, Number(value) || 0, String(name || '').slice(0, 120) || null, exp]);
        return pageUrl(cfg.host, pi) + '?k=' + sign(pi, exp);
    } catch (err) {
        logger.warn('[pay-page] registrar: ' + err.message);
        return null;
    }
}

/**
 * Compra aprovada: com que endereço ela vai pro Facebook?
 *  null         → pedido fora da página (chave desligada / fora do alcance): sai como sempre
 *  { url }      → a página exibiu o Pix deste pedido: sai com o endereço dela
 *  { skip }     → era pra página exibir e não exibiu (app antigo em cache, quadro não carregou): não sai
 */
async function sourceFor(pi) {
    try {
        const { rows: [o] } = await db.query(`SELECT host, shown_at FROM pay_page_orders WHERE pi = $1`, [String(pi || '')]);
        if (!o) return null;
        if (!o.shown_at) return { skip: true };
        db.query(`UPDATE pay_page_orders SET capi_at = NOW() WHERE pi = $1`, [pi]).catch(() => {});
        return { url: pageUrl(o.host, pi) };
    } catch (_) { return null; }
}

const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const HOME = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Pagamento</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#111;color:#bbb;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:15px;text-align:center;padding:24px}</style></head><body><div>Página de pagamento por Pix.<br>Abra pelo link do seu pedido.</div></body></html>`;

const FBQ = `!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');`;

// Mesmo CSS do bloco do popup (public/app.html, #mvCk .cb/.btn/.ss/.s1/.n/.wn)
const CSS = `*{box-sizing:border-box}html,body{margin:0;background:transparent}
body{display:flow-root;padding:0 18px;color:#fff;text-align:center;font-family:'DM Sans',-apple-system,BlinkMacSystemFont,sans-serif;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;overflow:hidden}
.cb{margin:12px 0 0;background:#000;border:1px dashed #444;border-radius:12px;padding:10px 12px;font-family:monospace;font-size:11px;color:#888;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}
.btn{display:flex;align-items:center;justify-content:center;gap:9px;width:100%;border:0;border-radius:16px;padding:16px;font-size:17px;font-weight:900;color:#fff;background:linear-gradient(90deg,#1fc767,#3ee07f);margin-top:12px;box-shadow:0 6px 24px rgba(62,224,127,.35);animation:ckP 1.6s infinite;font-family:inherit;cursor:pointer}
.btn.cp{background:linear-gradient(90deg,#e50914,#ff3840);box-shadow:0 6px 24px rgba(229,9,20,.4);animation:none}
@keyframes ckP{50%{transform:scale(1.03)}}
.ss{text-align:left;margin:12px 0 4px}
.s1{display:flex;gap:10px;align-items:center;margin-bottom:8px;font-size:13.5px}
.n{flex:0 0 24px;height:24px;border-radius:50%;background:#e50914;font-weight:900;font-size:13px;display:flex;align-items:center;justify-content:center}
.n.ok{background:#3ee07f;color:#000}
.wn{display:flex;gap:8px;text-align:left;background:rgba(245,208,103,.08);border:1px solid rgba(245,208,103,.3);border-radius:10px;padding:8px 10px;font-size:12px;color:#ddd;margin-top:4px}`;

function head(extra) {
    return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Pagamento por Pix</title>${extra || ''}</head>`;
}

function pixHtml({ pi, code, origin }) {
    const J = JSON.stringify;
    return head(`<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800;900&display=swap" rel="stylesheet"><style>${CSS}</style>`)
        + `<body><div class="cb" id="cb">${esc(code)}</div>`
        + `<button class="btn" id="bt" type="button">COPIAR CÓDIGO PIX</button>`
        + `<div class="ss"><div class="s1" id="s1"><div class="n">1</div><div><b>Toque em copiar o código</b></div></div>`
        + `<div class="s1"><div class="n">2</div><div><b>No app do banco: Pix → Copia e Cola</b></div></div>`
        + `<div class="s1"><div class="n">3</div><div><b>Cole, pague e volte pra cá</b></div></div></div>`
        + `<div class="wn"><svg width="16" height="16" viewBox="0 0 24 24" fill="#f5d067" style="flex:0 0 16px"><path d="M12 2L1 21h22zM11 9h2v6h-2zm0 8h2v2h-2z"/></svg><div><b>Não é chave Pix!</b> Não use "Pagar com chave" nem "Transferir". Use a opção <b>Copia e Cola</b>.</div></div>`
        + `<script>(function(){
var PI=${J(pi)},ORG=${J(origin)},K=(location.search.match(/[?&]k=([^&]+)/)||[])[1]||'';
try{history.replaceState(null,'',location.pathname)}catch(e){}
var CODE=document.getElementById('cb').textContent,adopted=false;
function post(t,x){var m={mvpg:1,pi:PI,t:t};if(x)for(var i in x)m[i]=x[i];try{parent.postMessage(m,ORG)}catch(e){}}
function h(){return Math.round(document.body.getBoundingClientRect().height*100)/100}
function setCopied(){var b=document.getElementById('bt');b.className='btn cp';b.textContent='COPIADO \\u2713 \\u00b7 COPIAR DE NOVO';var s=document.getElementById('s1');s.style.opacity='.5';s.innerHTML='<div class="n ok">\\u2713</div><div><b>C\\u00f3digo copiado</b></div>'}
if(location.hash==='#c')setCopied();
function old(){try{var t=document.createElement('textarea');t.value=CODE;t.setAttribute('readonly','');t.style.cssText='position:fixed;top:0;left:0;opacity:0';document.body.appendChild(t);t.select();t.setSelectionRange(0,99999);var ok=document.execCommand('copy')===true;t.remove();return ok}catch(e){return false}}
document.getElementById('bt').addEventListener('click',function(){
  function done(ok){if(ok){setCopied();post('copied')}else post('copyfail')}
  try{navigator.clipboard.writeText(CODE).then(function(){done(true)},function(){done(old())})}catch(e){done(old())}
});
function ready(){post('ready',{h:h()});try{new ResizeObserver(function(){post('h',{h:h()})}).observe(document.body)}catch(e){}}
var fired=false;function go(){if(fired)return;fired=true;ready()}
try{document.fonts.ready.then(go)}catch(e){}
setTimeout(go,2500);
function adopt(){
  if(adopted)return;adopted=true;
  fetch('/p/'+PI+'/v?k='+encodeURIComponent(K),{method:'POST'}).then(function(r){return r.json()}).then(function(d){
    if(!d||!d.pxs||!d.pxs.length)return;
    ${FBQ}
    d.pxs.forEach(function(p){fbq('set','autoConfig',false,p);fbq('init',p,d.um||{})});
    if(d.ic)d.pxs.forEach(function(p){fbq('trackSingle',p,'InitiateCheckout',{value:d.value,currency:'BRL'},{eventID:d.ic})});
  }).catch(function(){});
}
window.addEventListener('message',function(e){
  if(e.origin!==ORG||e.source!==parent)return;var d=e.data;
  if(!d||d.mvpg!==1||d.pi!==PI)return;
  if(d.t==='ok'){if(d.copied)setCopied();adopt()}
});
})();</script></body></html>`;
}

function paidHtml({ pi, origin }) {
    const J = JSON.stringify;
    return head(`<style>html,body{margin:0;background:transparent;color:#3ee07f;font-family:sans-serif;font-size:13px}</style>`)
        + `<body>Pagamento confirmado<script>(function(){
var PI=${J(pi)},ORG=${J(origin)},K=(location.search.match(/[?&]k=([^&]+)/)||[])[1]||'';
try{history.replaceState(null,'',location.pathname)}catch(e){}
function post(ok){try{parent.postMessage({mvpg:1,pi:PI,t:'fired',ok:ok},ORG)}catch(e){}}
fetch('/p/'+PI+'/s?k='+encodeURIComponent(K)).then(function(r){return r.json()}).then(function(d){
  if(!d||!d.paid||!d.pend||!d.pxs||!d.pxs.length){post(false);return}
  ${FBQ}
  d.pxs.forEach(function(p){fbq('set','autoConfig',false,p);fbq('init',p,d.um||{})});
  d.pxs.forEach(function(p){fbq('trackSingle',p,'Purchase',{value:d.value,currency:'BRL',content_type:'product'},{eventID:d.pe})});
  setTimeout(function(){fetch('/p/'+PI+'/d?k='+encodeURIComponent(K),{method:'POST'}).catch(function(){});post(true)},800);
}).catch(function(){post(false)});
})();</script></body></html>`;
}

async function orderState(pi) {
    const { rows: [o] } = await db.query(`SELECT * FROM pay_page_orders WHERE pi = $1`, [pi]);
    if (!o) return null;
    const [{ rows: paid }, { rows: [n] }] = await Promise.all([
        db.query(`SELECT 1 FROM processed_sales WHERE gateway = 'stripe' AND sale_id = $1 AND done = true LIMIT 1`, [pi]),
        db.query(`SELECT pix_code FROM pix_pending_notices WHERE gateway = 'stripe' AND sale_id = $1 ORDER BY created_at DESC LIMIT 1`, [pi]),
    ]);
    return { o, paid: paid.length > 0, code: (n && n.pix_code) || null };
}

// Pixel + dados de identificação (já em SHA-256) do lead deste pedido
async function pixelData(o) {
    const mp = require('./meta-pixel');
    const attr = await mp.findAttribution({ visitorId: o.vid, email: o.email });
    const targets = await mp.resolveTargets(attr);
    const um = {};
    if (o.email) um.em = mp.sha256(o.email);
    if (o.vid) um.external_id = o.vid;
    return { pxs: [...new Set(targets.map(t => t.pixel_id))], um, attr };
}

function headers(res, origin) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (origin) res.setHeader('Content-Security-Policy', 'frame-ancestors ' + origin);
}
const gone = res => { res.statusCode = 404; res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('Not found'); };

async function handle(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && path === '/') { headers(res); res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(HOME); }
    if (req.method === 'GET' && path === '/robots.txt') { res.setHeader('Content-Type', 'text/plain'); return res.end('User-agent: *\nDisallow: /\n'); }
    const m = path.match(/^\/p\/(pi_[A-Za-z0-9]{6,80})(\/[vsd])?$/);
    if (!m) return gone(res);
    const pi = m[1], sub = m[2] || '';
    const k = (String(req.url).match(/[?&]k=([^&]+)/) || [])[1] || '';
    if (!verify(pi, decodeURIComponent(k))) return gone(res);
    const st = await orderState(pi);
    if (!st) return gone(res);
    const { o } = st;
    const json = obj => { headers(res); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };

    if (sub === '' && req.method === 'GET') {
        let html = null;
        if (!st.paid && st.code) html = pixHtml({ pi, code: st.code, origin: o.origin });
        else if (st.paid && o.shown_at && !o.browser_at) html = paidHtml({ pi, origin: o.origin });
        if (!html) return gone(res);
        headers(res, o.origin);
        // cookies do Face no domínio de pagamento, a partir do clique guardado do PRÓPRIO lead
        try {
            const mp = require('./meta-pixel');
            const attr = await mp.findAttribution({ visitorId: o.vid, email: o.email });
            const fbc = mp.freshFbc(attr), ck = [];
            const opt = '; Max-Age=7776000; Path=/' + (isLocal(o.host) ? '' : '; SameSite=None; Secure; Partitioned');
            if (attr && attr.fbp && /^fb\.\d\.\d+\.\d+$/.test(attr.fbp)) ck.push('_fbp=' + attr.fbp + opt);
            if (fbc && /^fb\.\d\.\d+\.[A-Za-z0-9_-]+$/.test(fbc)) ck.push('_fbc=' + fbc + opt);
            if (ck.length) res.setHeader('Set-Cookie', ck);
        } catch (_) {}
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(html);
    }
    // "esta página foi exibida pra este pedido" → daqui pra frente o evento leva o endereço dela
    if (sub === '/v' && req.method === 'POST') {
        const { rows: first } = await db.query(`UPDATE pay_page_orders SET shown_at = NOW() WHERE pi = $1 AND shown_at IS NULL RETURNING pi`, [pi]);
        const pd = await pixelData(o);
        const ic = !st.paid ? 'pixgen_' + pi : null;
        if (first.length && ic) {
            require('./meta-pixel').sendServerEvent({ eventName: 'InitiateCheckout', email: o.email, visitorId: o.vid, eventId: ic,
                value: o.value, currency: 'BRL', contentName: o.name, sourceUrl: pageUrl(o.host, pi) }).catch(() => {});
        }
        return json({ ok: true, pxs: pd.pxs, um: pd.um, ic, value: Number(o.value) || 0 });
    }
    if (sub === '/s' && req.method === 'GET') {
        const pd = await pixelData(o);
        return json({ paid: st.paid, pend: !!o.shown_at && !o.browser_at, pxs: pd.pxs, um: pd.um, pe: 'stripe_' + pi, value: Number(o.value) || 0 });
    }
    if (sub === '/d' && req.method === 'POST') {
        if (st.paid) await db.query(`UPDATE pay_page_orders SET browser_at = NOW() WHERE pi = $1 AND browser_at IS NULL`, [pi]);
        return json({ ok: true });
    }
    return gone(res);
}

/** Montado ANTES de tudo no server.js: pedido pro domínio de pagamento nunca chega no app. */
function middleware(req, res, next) {
    loadCfg().then(cfg => {
        const host = String(req.headers.host || '').toLowerCase();
        if (!cfg.host || host !== cfg.host) return next();
        handle(req, res).catch(err => { logger.warn('[pay-page] ' + err.message); if (!res.headersSent) gone(res); });
    }, () => next());
}

async function stats() {
    const { rows: [r] } = await db.query(
        `SELECT COUNT(*)::int AS pix,
                COUNT(*) FILTER (WHERE o.shown_at IS NOT NULL)::int AS shown,
                COUNT(*) FILTER (WHERE ps.sale_id IS NOT NULL)::int AS paid,
                COUNT(*) FILTER (WHERE ps.sale_id IS NOT NULL AND o.shown_at IS NOT NULL)::int AS paid_shown,
                COUNT(*) FILTER (WHERE o.capi_at IS NOT NULL)::int AS capi,
                COUNT(*) FILTER (WHERE o.browser_at IS NOT NULL)::int AS browser
           FROM pay_page_orders o
           LEFT JOIN (SELECT DISTINCT sale_id FROM processed_sales WHERE gateway = 'stripe' AND done = true AND created_at > NOW() - INTERVAL '26 hours') ps ON ps.sale_id = o.pi
          WHERE o.created_at > NOW() - INTERVAL '24 hours'`);
    return r;
}

module.exports = { loadCfg, invalidate, register, sourceFor, middleware, stats, cleanHost, sign, verify };
