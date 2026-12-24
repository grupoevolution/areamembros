/**
 * =============================================================================
 * routes/user-roulette.js — ROLETA VIP (lado do cliente)
 * =============================================================================
 *
 * O QUE É (em português de gente):
 *   O cliente toca no banner dourado "ROLETA VIP" em Minhas Compras, gira uma
 *   roleta e leva um prêmio de verdade na hora.
 *
 * QUANTOS GIROS: 1 giro grátis POR E-MAIL NA VIDA (não é 1 por dia). Depois
 *   desse, só ganha giro convidando gente nova pelo link (+1 por visitante
 *   novo, teto de 3 por dia) ou tirando "+1 GIRO" na própria roda.
 *
 * O QUE SAI DE VERDADE (só isso):
 *   - CHAMADA DE VÍDEO  → ele escolhe 1 entre até 3 modelos e o acesso cai
 *                         em "Minhas Compras" (mesmo fluxo da compra).
 *   - CONTEÚDO SECRETO  → acesso ao produto de conteúdo configurado.
 *   - +1 GIRO           → ganha mais um giro e gira de novo na hora.
 *
 * O QUE NUNCA SAI (é só decoração pra roda ficar tentadora):
 *   ★ R$ 1.000, ACESSO VIP, PREMIUM, GRUPOS LIBERADOS.
 *
 * REGRA DE OURO DE SEGURANÇA: prêmio vale dinheiro, então QUEM SORTEIA É O
 * SERVIDOR. O app só anima a roda até a fatia que o servidor mandou. Nada do
 * que o cliente envia decide prêmio.
 *
 * =============================================================================
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { logger } = require('../lib/logger');
const { requireUser } = require('../lib/user-auth');
const growth = require('../lib/growth-tests');

// Pesos do sorteio (o 1º giro da vida do cliente é SEMPRE 'call', programado)
const WEIGHTS = { call: 45, content: 30, spin: 25 };

// Teto de segurança: no máximo 5 prêmios "+1 GIRO" por dia por e-mail.
// Sem isso, uma sequência de sorte vira giro infinito.
const MAX_SPIN_PRIZES_PER_DAY = 5;

// Convite (config do painel): quantos AMIGOS valem 1 giro e o teto de giros
// por convite ao dia. Padrão combinado com o dono: 2 amigos = 1 giro, 1/dia.

// "Hoje" sempre no fuso de Brasília (igual ao resto do sistema)
const TODAY_BR = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;


// ─────────────────────────────────────────────────────────────────────────────
// CONFIG (gamification_config → key 'roulette')
// ─────────────────────────────────────────────────────────────────────────────
// Vazio = compartilha SÓ o link (decisão do dono 28/10: texto junto parecia spam/vírus)
const DEFAULT_SHARE_TEXT = '';
// Cartão com FOTO que o WhatsApp monta quando o link do convite é colado
// (etiquetas og:* servidas em /?convite=...). Editável no painel.
const DEFAULT_SHARE_IMAGE = 'https://midia.b-cdn.net/IMG_1968.jpg';
const DEFAULT_SHARE_TITLE = 'Ela tá online agora 🔥';
const DEFAULT_SHARE_DESC = 'Chamada de vídeo grátis. Clique pra entrar.';
async function loadConfig() {
    const fallback = {
        share_text: DEFAULT_SHARE_TEXT, share_image: DEFAULT_SHARE_IMAGE, share_title: DEFAULT_SHARE_TITLE, share_desc: DEFAULT_SHARE_DESC,
        ref_friends_per_spin: 2, ref_max_spins_per_day: 1,
        enabled: false, popup_enabled: true, popup_delay_sec: 5, call_product_ids: [], invite_on: false,
        content_product_id: null, no_spins_reminder_days: 3,
    };
    try {
        const { rows } = await db.query(`SELECT value FROM gamification_config WHERE key = 'roulette'`);
        const v = rows[0]?.value || {};
        // Lembrete pra quem está SEM giro (tela de compartilhar). 0 = nunca.
        // Ausente no config antigo → 3 dias (padrão combinado com o dono).
        const rem = (v.no_spins_reminder_days === null || v.no_spins_reminder_days === undefined)
            ? 3 : parseInt(v.no_spins_reminder_days, 10);
        return {
            enabled: v.enabled === true,
            // Convidar amigos pela roleta: DESLIGADO (dono, 23/12: não trazia tráfego). Links antigos seguem valendo.
            invite_on: v.invite_on === true,
            // A roleta abre sozinha em 2 momentos (decisão do dono): ao entrar
            // no CATÁLOGO e ao VOLTAR do checkout sem comprar (carrinho
            // abandonado). O banner de Minhas Compras continua sendo o caminho
            // pra abrir quando ele quiser. Ausente = LIGADO.
            popup_enabled: v.popup_enabled !== false,
            popup_delay_sec: Math.max(0, Math.min(120, parseInt(v.popup_delay_sec, 10) || 5)),
            call_product_ids: (Array.isArray(v.call_product_ids) ? v.call_product_ids : [])
                .map(n => parseInt(n, 10)).filter(Boolean).slice(0, 3),
            content_product_id: parseInt(v.content_product_id, 10) || null,
            no_spins_reminder_days: Math.max(0, Math.min(60, isNaN(rem) ? 3 : rem)),
            // Texto que vai JUNTO com o link no compartilhar (editável no painel)
            share_text: String(v.share_text != null ? v.share_text : DEFAULT_SHARE_TEXT).trim().slice(0, 300),
            share_image: /^https:\/\//.test(String(v.share_image || '')) ? String(v.share_image).slice(0, 500) : DEFAULT_SHARE_IMAGE,
            share_title: String(v.share_title || DEFAULT_SHARE_TITLE).slice(0, 80),
            share_desc: String(v.share_desc || DEFAULT_SHARE_DESC).slice(0, 160),
            ref_friends_per_spin: Math.max(1, Math.min(10, parseInt(v.ref_friends_per_spin, 10) || 2)),
            ref_max_spins_per_day: Math.max(0, Math.min(10, (v.ref_max_spins_per_day === 0 || v.ref_max_spins_per_day === '0') ? 0 : (parseInt(v.ref_max_spins_per_day, 10) || 1))),
        };
    } catch (err) {
        logger.warn('[roleta] falha lendo config:', err.message);
        return fallback;
    }
}

// A roleta só "existe" pro cliente se estiver ligada E tiver pelo menos uma
// modelo de chamada configurada (senão o prêmio principal não tem o que
// entregar e o cliente ficaria com a mão abanando).
function configUsable(cfg) {
    return cfg.enabled && cfg.call_product_ids.length > 0;
}


// ─────────────────────────────────────────────────────────────────────────────
// ESTADO POR E-MAIL
// ─────────────────────────────────────────────────────────────────────────────
function newRefCode() {
    // 8 caracteres, sem confundir 0/O e 1/I (o cliente pode digitar/ler)
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(8);
    let out = '';
    for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
}

/**
 * Pega (ou cria) o estado do cliente. Cliente novo NASCE com 1 giro.
 * Idempotente: chamar várias vezes não dá giro extra.
 */
async function getOrCreateState(email) {
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const { rows } = await db.query(
                `INSERT INTO roulette_state (email, spins, ref_code)
                 VALUES ($1, 1, $2)
                 ON CONFLICT (email) DO NOTHING
                 RETURNING *`,
                [email, newRefCode()]
            );
            if (rows[0]) return rows[0];
        } catch (_) { /* código de convite colidiu — tenta outro na volta seguinte */ }

        const { rows: found } = await db.query(`SELECT *, (credit_date = ${TODAY_BR}) AS credit_date_br_today FROM roulette_state WHERE email = $1`, [email]);
        if (found[0]) {
            // Estado antigo sem código de convite (banco de antes): gera agora
            if (!found[0].ref_code) {
                try {
                    const { rows: up } = await db.query(
                        `UPDATE roulette_state SET ref_code = $2 WHERE email = $1 AND ref_code IS NULL RETURNING *`,
                        [email, newRefCode()]
                    );
                    if (up[0]) return up[0];
                } catch (_) { continue; } // colisão de código: tenta de novo
            }
            return found[0];
        }
        // colisão de ref_code no INSERT (raríssimo) → novo código na próxima volta
    }
    throw new Error('não consegui criar o estado da roleta');
}


// Converte amigos pendentes em giro: a cada N amigos (config) → +1 giro,
// respeitando o teto de giros por convite do dia. Atômico (1 UPDATE por giro).
// O que passa do teto NÃO se perde: fica em ref_pending e vira giro amanhã.
// Retorna quantos giros foram liberados agora.
async function settleRef(email, cfg) {
    const per = cfg.ref_friends_per_spin, max = cfg.ref_max_spins_per_day;
    if (!email || max <= 0) return 0;
    let granted = 0;
    for (let i = 0; i < max; i++) {
        const { rows } = await db.query(
            `UPDATE roulette_state
                SET spins = spins + 1,
                    ref_pending = ref_pending - $2,
                    credited_today = CASE WHEN credit_date = ${TODAY_BR} THEN credited_today + 1 ELSE 1 END,
                    credit_date = ${TODAY_BR}
              WHERE email = $1 AND ref_pending >= $2
                AND (credit_date IS NULL OR credit_date < ${TODAY_BR} OR credited_today < $3)
              RETURNING ref_code`,
            [email, per, max]
        );
        if (!rows.length) break;
        granted++;
        // painel ("giros ganhos por convite") conta visitas credited: marca 1 por giro
        await db.query(
            `UPDATE roulette_ref_visits SET credited = true
              WHERE ctid = (SELECT ctid FROM roulette_ref_visits
                             WHERE ref_code = $1 AND credited = false ORDER BY created_at DESC LIMIT 1)`,
            [rows[0].ref_code]
        ).catch(() => {});
    }
    return granted;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/user/roulette/state
// Diz se a roleta está ligada, quantos giros ele tem e se pode abrir o popup.
//
// REGRA DO GIRO (combinada com o dono): é 1 giro grátis POR E-MAIL NA VIDA —
// não é 1 por dia. Quem cria o giro é o getOrCreateState (INSERT ... ON CONFLICT
// DO NOTHING, ou seja, só na primeira vez). A ÚNICA outra forma de ganhar giro é
// o convite (/roulette/track-ref: alguém novo entra pelo link dele, +1 giro,
// teto de 3 por dia) e o prêmio "+1 GIRO" da própria roda.
//
// O popup automático (chave `popup_enabled`, LIGADA por padrão) abre no máximo
// 1x por dia — o próprio GET marca a data. O app chama nos 2 momentos que o
// dono pediu: ao abrir o catálogo e ao voltar do checkout sem comprar. Abrir
// pelo banner de Minhas Compras usa ?peek=1 (não gasta o popup do dia).
// ?peek=1 → só lê, NÃO gasta o popup do dia (usado depois de girar).
// ─────────────────────────────────────────────────────────────────────────────
router.get('/roulette/state', requireUser, async (req, res) => {
    try {
        const cfg = await loadConfig();
        if (!configUsable(cfg)) {
            return res.json({ success: true, enabled: false, spins: 0, show_popup: false, mode: null, first_done: false, popup_enabled: false });
        }
        // Lead anônimo de funil não entra na roleta (prêmio vale dinheiro e
        // o e-mail é a identidade). Só cliente identificado.
        if (req.user.anonymous) {
            return res.json({ success: true, enabled: false, spins: 0, show_popup: false, mode: null, first_done: false, popup_enabled: false });
        }

        const email = req.user.email;
        let st = await getOrCreateState(email);
        const peek = req.query.peek === '1';
        // amigos guardados de ontem (teto estourado) viram giro hoje
        try {
            if ((st.ref_pending || 0) >= cfg.ref_friends_per_spin && await settleRef(email, cfg) > 0) {
                st = await getOrCreateState(email);
            }
        } catch (_) {}
        // CONVIDADO: entrou pelo link de um amigo e ainda não girou → o app
        // mostra "seu amigo te deu 1 giro grátis".
        let invited = false;
        try {
            if (st.first_spin_done !== true && st.spins > 0) {
                const { rows: iv } = await db.query(
                    `SELECT 1 FROM roulette_ref_visits WHERE LOWER(customer_email) = $1 LIMIT 1`, [String(email).toLowerCase()]);
                invited = iv.length > 0;
            }
        } catch (_) {}
        const capToday = cfg.ref_max_spins_per_day <= 0
            || (st.credit_date && String(st.credit_date_br_today) === 'true' && st.credited_today >= cfg.ref_max_spins_per_day);

        // DOIS popups, duas janelas (o app usa o `mode` pra escolher a tela):
        //   'spin'  → tem giro na conta: convite pra girar. No máximo 1x por dia.
        //   'share' → sem giro: "seus giros acabaram, chame um amigo". Aparece
        //             1x a cada N dias (config do painel; 0 = nunca).
        // Com o popup desligado no painel, nem marca data nem devolve modo —
        // o app só usa o state pra pintar o banner e abrir a roleta no toque.
        const popupOn = cfg.popup_enabled === true;
        let showPopup = false;
        let mode = null;
        if (!popupOn) {
            showPopup = false;
        } else if (!peek && st.spins > 0) {
            // Marca o popup do dia de forma atômica: quem chegar primeiro leva.
            const { rows } = await db.query(
                `UPDATE roulette_state
                    SET last_popup_date = ${TODAY_BR}
                  WHERE email = $1
                    AND (last_popup_date IS NULL OR last_popup_date < ${TODAY_BR})
                  RETURNING email`,
                [email]
            );
            showPopup = rows.length > 0;
            if (showPopup) mode = 'spin';
        } else if (!peek && st.spins <= 0 && cfg.invite_on && cfg.no_spins_reminder_days > 0) {
            const { rows } = await db.query(
                `UPDATE roulette_state
                    SET last_share_popup_date = ${TODAY_BR}
                  WHERE email = $1
                    AND (last_share_popup_date IS NULL
                         OR last_share_popup_date <= ${TODAY_BR} - ($2::int))
                  RETURNING email`,
                [email, cfg.no_spins_reminder_days]
            );
            showPopup = rows.length > 0;
            if (showPopup) mode = 'share';
        }

        // PRÊMIO PENDENTE: ele ganhou a chamada e saiu antes de escolher a
        // modelo (voltar do Android, app fechado, ligação…). Sem isso o giro
        // já estava gasto, a pendência ficava presa no banco pra sempre e o
        // cliente reabria com 0 giros — "a roleta roubou meu prêmio". O app
        // usa pending_call pra cair DIRETO na tela de escolher a modelo.
        let pendingCall = null;
        try {
            const { rows: [pend] } = await db.query(
                `SELECT id FROM roulette_prizes
                  WHERE LOWER(email) = $1 AND kind = 'call' AND claimed = false
                  ORDER BY id DESC LIMIT 1`,
                [email]
            );
            if (pend) {
                const options = await callOptions(cfg.call_product_ids);
                if (options.length) pendingCall = { prize_id: pend.id, options };
            }
        } catch (_) {}

        // TESTE roleta × presente: só o 1º prêmio da vida (sempre chamada). Lado fixo por e-mail.
        let giftArm = null, giftNew = false;
        try {
            const gt = await growth.config('roulette_gift');
            if (gt.on) {
                giftArm = growth.arm('roulette_gift', email, gt.pct);
                giftNew = st.first_spin_done !== true && st.spins > 0;
            }
        } catch (_) {}

        return res.json({
            success: true,
            enabled: true,
            gift_arm: giftArm,
            gift_new: giftNew,
            share_off: !cfg.invite_on,
            spins: st.spins,
            show_popup: showPopup,
            mode,
            first_done: st.first_spin_done === true,
            popup_enabled: popupOn,
            popup_delay_sec: cfg.popup_delay_sec,
            ref_code: st.ref_code,
            share_text: cfg.share_text,
            // convite: progresso da meta (barrinha no app)
            ref_pending: Math.min(st.ref_pending || 0, cfg.ref_friends_per_spin),
            ref_needed: cfg.ref_friends_per_spin,
            ref_cap_today: capToday === true,
            ref_enabled: cfg.invite_on && cfg.ref_max_spins_per_day > 0,
            invited,
            pending_call: pendingCall,
        });
    } catch (err) {
        logger.error('[roleta] state:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// Sorteio (SERVIDOR decide)
// ─────────────────────────────────────────────────────────────────────────────
function drawKind(pool) {
    const total = pool.reduce((s, k) => s + WEIGHTS[k], 0);
    let r = Math.random() * total;
    for (const k of pool) {
        r -= WEIGHTS[k];
        if (r <= 0) return k;
    }
    return pool[pool.length - 1];
}

async function spinPrizesToday(email) {
    const { rows } = await db.query(
        `SELECT COUNT(*)::int AS n FROM roulette_prizes
          WHERE LOWER(email) = $1 AND kind = 'spin'
            AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date = ${TODAY_BR}`,
        [email]
    );
    return rows[0]?.n || 0;
}

// O que conta como produto de CHAMADINHA. O painel aceita 3 formas de cadastrar
// (mesma regra do editor de produto): vídeo direto, chamada vinculada, ou o tipo
// 'video_call'. Filtrar só pelo tipo deixava de fora os produtos reais do dono
// (que aparecem como "Externo · Chamadinha" na lista).
const CALL_PRODUCT_SQL = `(
    product_type = 'video_call'
    OR video_call_id IS NOT NULL
    OR NULLIF(TRIM(COALESCE(direct_call_video_url, '')), '') IS NOT NULL
)`;

// Modelos de chamada disponíveis pro prêmio (na ordem que o dono configurou)
async function callOptions(ids) {
    if (!ids.length) return [];
    const { rows } = await db.query(
        `SELECT id, name,
                COALESCE(NULLIF(call_photo_url, ''), NULLIF(banner_url, '')) AS photo
           FROM products
          WHERE id = ANY($1::int[]) AND is_active = true AND ${CALL_PRODUCT_SQL}
          ORDER BY array_position($1::int[], id)`,
        [ids]
    );
    return rows.map(r => ({ id: r.id, name: r.name, photo: r.photo || null }));
}


// ─────────────────────────────────────────────────────────────────────────────
// GET /api/user/roulette/invite-models  (SEM login)
// Fotos/nomes das modelos de chamada da roleta pra faixa do popup do CONVIDADO
// (quem chega pelo link de um amigo ainda não tem e-mail). Só leitura.
// ─────────────────────────────────────────────────────────────────────────────
let _inviteModelsCache = { at: 0, data: null };
router.get('/roulette/invite-models', async (req, res) => {
    try {
        if (_inviteModelsCache.data && Date.now() - _inviteModelsCache.at < 5 * 60 * 1000) {
            return res.json(_inviteModelsCache.data);
        }
        const cfg = await loadConfig();
        let models = [];
        if (configUsable(cfg)) {
            models = (await callOptions(cfg.call_product_ids))
                .filter(m => m.photo)
                .slice(0, 12)
                .map(m => ({ name: String(m.name || '').replace(/^\s*(chamada( de v[ií]deo)?|video ?chamada)\s*(com|da|de)?\s*/i, '').split(/[\s\-–|·]/)[0] || m.name, photo: m.photo }));
        }
        const data = { success: true, enabled: configUsable(cfg), models };
        _inviteModelsCache = { at: Date.now(), data };
        return res.json(data);
    } catch (err) {
        return res.json({ success: true, enabled: false, models: [] });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// POST /api/user/roulette/spin
// ─────────────────────────────────────────────────────────────────────────────
router.post('/roulette/spin', requireUser, async (req, res) => {
    try {
        const cfg = await loadConfig();
        if (!configUsable(cfg) || req.user.anonymous) {
            return res.status(403).json({ success: false, error: 'Roleta indisponível agora.' });
        }

        const email = req.user.email;
        await getOrCreateState(email);

        // Gasta 1 giro de forma atômica — sem saldo, sem giro.
        const { rows: spent } = await db.query(
            `UPDATE roulette_state SET spins = spins - 1
              WHERE email = $1 AND spins > 0
              RETURNING spins, first_spin_done`,
            [email]
        );
        if (!spent[0]) {
            return res.status(400).json({ success: false, error: 'Você não tem giro disponível agora.' });
        }
        let spinsLeft = spent[0].spins;
        const isFirst = spent[0].first_spin_done !== true;

        // ── Decide o prêmio ────────────────────────────────────────────────
        // (first_spin_done só é marcado DEPOIS da entrega dar certo — se a
        // config quebrar e o giro for devolvido, a garantia do 1º giro =
        // chamada continua valendo na próxima tentativa)
        let kind;
        if (isFirst) {
            kind = 'call'; // 1º giro da vida: SEMPRE chamada (programado)
        } else {
            const pool = ['call'];
            if (cfg.content_product_id) pool.push('content');
            if (await spinPrizesToday(email) < MAX_SPIN_PRIZES_PER_DAY) pool.push('spin');
            kind = drawKind(pool);
        }

        // ── Entrega ────────────────────────────────────────────────────────
        if (kind === 'call') {
            const options = await callOptions(cfg.call_product_ids);
            if (!options.length) {
                // Configuração quebrou no meio do caminho: devolve o giro.
                await db.query(`UPDATE roulette_state SET spins = spins + 1 WHERE email = $1`, [email]);
                return res.status(503).json({ success: false, error: 'Roleta indisponível agora.' });
            }
            const { rows: [prize] } = await db.query(
                `INSERT INTO roulette_prizes (email, kind, claimed) VALUES ($1, 'call', false) RETURNING id`,
                [email]
            );
            if (isFirst) {
                await db.query(`UPDATE roulette_state SET first_spin_done = true WHERE email = $1`, [email]);
                try { const gt = await growth.config('roulette_gift'); if (gt.on) growth.note('roulette_gift', email, growth.arm('roulette_gift', email, gt.pct), 'open'); } catch (_) {}
            }
            return res.json({ success: true, prize: { kind: 'call', prize_id: prize.id }, options, spins: spinsLeft });
        }

        if (kind === 'content') {
            let granted;
            try {
                granted = await grantAccess(email, cfg.content_product_id, null);
            } catch (err) {
                // Produto do conteúdo foi desativado/apagado depois de configurado:
                // devolve o giro (igual ao caminho da chamada) em vez de engolir
                // o giro e responder "Erro interno".
                logger.warn('[roleta] prêmio de conteúdo falhou (produto inválido?): ' + err.message);
                await db.query(`UPDATE roulette_state SET spins = spins + 1 WHERE email = $1`, [email]).catch(() => {});
                return res.status(503).json({ success: false, error: 'Roleta indisponível agora.' });
            }
            const { rows: [prize] } = await db.query(
                `INSERT INTO roulette_prizes (email, kind, product_id, claimed)
                 VALUES ($1, 'content', $2, true) RETURNING id`,
                [email, cfg.content_product_id]
            );
            return res.json({
                success: true,
                prize: { kind: 'content', prize_id: prize.id, product_name: granted.product_name || null },
                spins: spinsLeft,
            });
        }

        // '+1 GIRO'
        const { rows: [after] } = await db.query(
            `UPDATE roulette_state SET spins = spins + 1 WHERE email = $1 RETURNING spins`,
            [email]
        );
        spinsLeft = after ? after.spins : spinsLeft + 1;
        const { rows: [prize] } = await db.query(
            `INSERT INTO roulette_prizes (email, kind, claimed) VALUES ($1, 'spin', true) RETURNING id`,
            [email]
        );
        return res.json({ success: true, prize: { kind: 'spin', prize_id: prize.id }, spins: spinsLeft });
    } catch (err) {
        logger.error('[roleta] spin:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// Concede o acesso — MESMA porta de entrada da compra (user_access ativo).
//
// Cuidados com o banco:
//   - Existe um índice único de "1 acesso ativo por (email, produto)". Então:
//     • já tem acesso ativo e AINDA NÃO usou  → reaproveita (não duplica).
//     • já tem e JÁ consumiu a chamada        → marca 'replaced' e cria uma
//       linha nova (slot novo pra ligar de novo) — é o mesmo que a recompra faz.
//   - granted_by = 'roulette' e sale_id = NULL → não polui relatório de vendas.
// ─────────────────────────────────────────────────────────────────────────────
async function grantAccess(email, productId, prizeId) {
    const { rows: [product] } = await db.query(
        `SELECT id, name, product_type FROM products WHERE id = $1 AND is_active = true`,
        [productId]
    );
    if (!product) throw new Error('produto do prêmio não existe ou está inativo');

    return db.transaction(async (client) => {
        const { rows: [existing] } = await client.query(
            `SELECT id FROM user_access
              WHERE LOWER(email) = $1 AND product_id = $2 AND status = 'active'
                AND (expires_at IS NULL OR expires_at > NOW())
              FOR UPDATE`,
            [email, productId]
        );

        if (existing) {
            // A chamada só é "gasta" quando existe registro no histórico.
            // São DOIS históricos: o legado (chamada cadastrada no Remarketing)
            // e o de produto (chamadinha com link direto — o caso do dono).
            // Se ignorar o segundo, o prêmio novo cairia num acesso JÁ usado e
            // o cliente ficaria sem poder ligar.
            const { rows: used } = await client.query(
                `SELECT 1 FROM customer_call_history
                  WHERE LOWER(customer_email) = $1 AND user_access_id = $2
                 UNION ALL
                 SELECT 1 FROM product_call_history
                  WHERE LOWER(customer_email) = $1 AND user_access_id = $2
                 LIMIT 1`,
                [email, existing.id]
            );
            if (!used.length) {
                // Acesso intacto: o prêmio já está lá, não precisa duplicar.
                return { access_id: existing.id, reused: true, product_name: product.name };
            }
            await client.query(
                `UPDATE user_access
                    SET status = 'replaced', revoked_at = NOW(), revoke_reason = 'Prêmio da Roleta VIP (slot novo)'
                  WHERE id = $1`,
                [existing.id]
            );
        }

        const { rows: [ins] } = await client.query(
            `INSERT INTO user_access (email, product_id, status, granted_by, metadata)
             VALUES ($1, $2, 'active', 'roulette', $3::jsonb)
             RETURNING id`,
            [email, productId, JSON.stringify({
                granted_via: 'roulette',
                prize_id: prizeId || null,
                product_type: product.product_type,
                at: new Date().toISOString(),
            })]
        );
        return { access_id: ins.id, reused: false, product_name: product.name };
    });
}


// ─────────────────────────────────────────────────────────────────────────────
// POST /api/user/roulette/claim-call { prize_id, product_id }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/roulette/claim-call', requireUser, async (req, res) => {
    try {
        const cfg = await loadConfig();
        if (!configUsable(cfg) || req.user.anonymous) {
            return res.status(403).json({ success: false, error: 'Roleta indisponível agora.' });
        }

        const email = req.user.email;
        const prizeId = parseInt(req.body?.prize_id, 10);
        const productId = parseInt(req.body?.product_id, 10);
        if (!prizeId || !productId) {
            return res.status(400).json({ success: false, error: 'Escolha uma modelo pra continuar.' });
        }
        // O produto TEM que ser um dos configurados pelo dono
        if (!cfg.call_product_ids.includes(productId)) {
            return res.status(400).json({ success: false, error: 'Essa opção não está disponível.' });
        }

        // Fecha a pendência ANTES de conceder (atômico: só a 1ª chamada passa).
        const { rows: claimed } = await db.query(
            `UPDATE roulette_prizes
                SET claimed = true, product_id = $3
              WHERE id = $1 AND LOWER(email) = $2 AND kind = 'call' AND claimed = false
              RETURNING id`,
            [prizeId, email, productId]
        );
        if (!claimed.length) {
            return res.status(400).json({ success: false, error: 'Esse prêmio já foi resgatado.' });
        }

        try {
            const granted = await grantAccess(email, productId, prizeId);
            try { const gt = await growth.config('roulette_gift'); if (gt.on) growth.note('roulette_gift', email, growth.arm('roulette_gift', email, gt.pct), 'call'); } catch (_) {}
            return res.json({ success: true, product_name: granted.product_name, product_id: productId });
        } catch (err) {
            // Não conseguiu entregar: devolve a pendência pro cliente tentar de novo
            await db.query(
                `UPDATE roulette_prizes SET claimed = false, product_id = NULL WHERE id = $1`,
                [prizeId]
            ).catch(() => {});
            throw err;
        }
    } catch (err) {
        logger.error('[roleta] claim-call:', err);
        return res.status(500).json({ success: false, error: 'Não consegui liberar agora. Tenta de novo.' });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// POST /api/user/roulette/share — o cliente clicou em COMPARTILHAR (só conta)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/roulette/share', requireUser, async (req, res) => {
    try {
        await getOrCreateState(req.user.email);
        await db.query(
            `UPDATE roulette_state SET share_count = share_count + 1,
                    first_share_at = COALESCE(first_share_at, NOW())
              WHERE email = $1`, [req.user.email]);
    } catch (_) {}
    return res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/user/roulette/track-ref { code, visitor_id }  (SEM login)
// Alguém abriu o app pelo link de convite → dono do código ganha +1 giro.
// Conta 1 vez por visitante e no máximo 3 por dia.
// ─────────────────────────────────────────────────────────────────────────────
const { optionalUser } = require('../lib/user-auth');
router.post('/roulette/track-ref', optionalUser, async (req, res) => {
    try {
        const code = String(req.body?.code || '').trim().toUpperCase().slice(0, 16);
        const visitorId = String(req.body?.visitor_id || '').trim().slice(0, 80);
        // convite de quem COMPROU: 'g' (grupo) ou 'c' (chamada). Não rende giro: é só medição.
        const kind = /^[gc]$/.test(String(req.body?.kind || '')) ? String(req.body.kind) : null;
        if (!code || !visitorId || !/^[A-Z0-9]{4,16}$/.test(code)) {
            return res.json({ success: true, credited: false });
        }

        const { rows: [owner] } = await db.query(
            `SELECT email, credited_today, credit_date FROM roulette_state WHERE ref_code = $1`,
            [code]
        );
        if (!owner) return res.json({ success: true, credited: false });

        // Visitante novo? (dedupe)
        // Já logado (cliente antigo, ou o próprio dono testando o link) nunca
        // passa pelo cadastro → carimba o e-mail AQUI, senão fica anônimo no painel.
        const knownEmail = (req.user && req.user.email && !req.user.anonymous) ? String(req.user.email).toLowerCase() : null;
        if (knownEmail && knownEmail === String(owner.email || '').toLowerCase()) {
            return res.json({ success: true, credited: false }); // abriu o próprio link
        }
        const { rows: visit } = await db.query(
            `INSERT INTO roulette_ref_visits (ref_code, visitor_id, customer_email, kind) VALUES ($1, $2, $3, $4)
             ON CONFLICT (ref_code, visitor_id) DO UPDATE SET customer_email = COALESCE(roulette_ref_visits.customer_email, EXCLUDED.customer_email)
             RETURNING ref_code, (xmax = 0) AS inserted`,
            [code, visitorId, knownEmail, kind]
        );
        if (visit.length && !visit[0].inserted) visit.length = 0; // visita repetida: só atualizou o e-mail
        if (!visit.length || kind) return res.json({ success: true, credited: false });

        // +1 amigo na conta do dono do link; vira giro quando fechar a meta
        // (N amigos = 1 giro) e couber no teto do dia — senão fica guardado.
        await db.query(`UPDATE roulette_state SET ref_pending = ref_pending + 1 WHERE ref_code = $1`, [code]);
        const cfg = await loadConfig();
        const granted = await settleRef(owner.email, cfg);
        return res.json({ success: true, credited: granted > 0 });
    } catch (err) {
        logger.error('[roleta] track-ref:', err);
        return res.json({ success: true, credited: false });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// BARRA DE NOTIFICAÇÃO (teste A/B/C). GET diz ao app se a versão C (giro de
// brinde) pode entrar no sorteio e se o dono já fixou uma vencedora no painel.
// POST dá o giro de brinde: 1x por pessoa NA VIDA, só com aparelho inscrito.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/push-bar', optionalUser, async (req, res) => {
    let winner = null, cOk = false;
    try {
        const { rows } = await db.query(`SELECT value FROM gamification_config WHERE key = 'push_bar'`);
        const w = rows[0] && rows[0].value && rows[0].value.winner;
        if (['A', 'B', 'C'].includes(w)) winner = w;
    } catch (_) {}
    try {
        const email = req.user && !req.user.anonymous ? req.user.email : null;
        if (email) {
            const cfg = await loadConfig();
            if (configUsable(cfg)) {
                const { rows } = await db.query(`SELECT push_bonus_at FROM roulette_state WHERE email = $1`, [email]);
                cOk = !(rows[0] && rows[0].push_bonus_at);
            }
        }
    } catch (_) {}
    return res.json({ success: true, winner, c_ok: cOk });
});

router.post('/push-bar/bonus', requireUser, async (req, res) => {
    try {
        if (req.user.anonymous) return res.json({ success: false });
        const email = req.user.email;
        const cfg = await loadConfig();
        if (!configUsable(cfg)) return res.json({ success: false });
        // precisa ter ativado de verdade (aparelho inscrito no push)
        const { rows: sub } = await db.query(
            `SELECT 1 FROM push_subscriptions WHERE LOWER(customer_email) = LOWER($1) LIMIT 1`, [email]);
        if (!sub.length) return res.json({ success: false, error: 'sem inscrição' });
        await getOrCreateState(email);
        const { rows } = await db.query(
            `UPDATE roulette_state SET spins = spins + 1, push_bonus_at = NOW()
             WHERE email = $1 AND push_bonus_at IS NULL RETURNING spins`, [email]);
        return res.json({ success: true, granted: rows.length > 0, spins: rows[0] ? rows[0].spins : null });
    } catch (err) {
        logger.warn('[roleta] brinde do push: ' + err.message);
        return res.status(500).json({ success: false });
    }
});

// ─────────────────────────────────────────────────────────────────────
// TESTE ROLETA × PRESENTE — o app avisa que mostrou (1x por e-mail)
// ─────────────────────────────────────────────────────────────────────
router.post('/roulette/gift-event', requireUser, async (req, res) => {
    try {
        if (req.user.anonymous) return res.json({ success: true });
        const gt = await growth.config('roulette_gift');
        if (gt.on && req.body?.step === 'shown') {
            growth.note('roulette_gift', req.user.email, growth.arm('roulette_gift', req.user.email, gt.pct), 'shown');
        }
    } catch (_) {}
    return res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────
// CONVITE DE QUEM COMPROU (tela de "Pagamento confirmado")
// A = amigo entra num GRUPO · B = amigo ganha uma CHAMADA grátis.
// O link é o mesmo /?convite=CODIGO da roleta, com &k=g<grupo> ou &k=c.
// ─────────────────────────────────────────────────────────────────────
async function inviteGroup(productId, fallbackId) {
    const pick = async (where, params) => {
        const { rows } = await db.query(
            `SELECT id, name, avatar_url FROM groups WHERE active = true AND is_free = false AND ${where} LIMIT 1`, params);
        return rows[0] || null;
    };
    let g = null;
    if (productId) g = await pick(`product_id = $1`, [productId]);
    if (!g && fallbackId) g = await pick(`id = $1`, [fallbackId]);
    if (!g) g = await pick(`product_id IS NOT NULL ORDER BY pinned DESC, display_order, id`, []);
    return g;
}

router.get('/buyer-invite', requireUser, async (req, res) => {
    try {
        if (req.user.anonymous) return res.json({ success: true, on: false });
        const cfg = await growth.config('buyer_invite');
        if (!cfg.on) return res.json({ success: true, on: false });
        const email = req.user.email;
        let arm = growth.arm('buyer_invite', email, cfg.pct);
        const st = await getOrCreateState(email);
        const rcfg = await loadConfig();
        const models = configUsable(rcfg) ? await callOptions(rcfg.call_product_ids) : [];
        const g = await inviteGroup(parseInt(req.query.product, 10) || 0, cfg.group_id);
        // o lado sem o que entregar cai no outro (sem roleta → grupo; sem grupo → chamada)
        if (arm === 'B' && !models.length) arm = 'A';
        if (arm === 'A' && !g) arm = models.length ? 'B' : null;
        if (!arm || !st.ref_code) return res.json({ success: true, on: false });
        const base = '/?convite=' + encodeURIComponent(st.ref_code);
        if (arm === 'A') {
            const gname = require('./user-groups').groupDisplayName(g.name, req, null);
            return res.json({ success: true, on: true, arm, link: base + '&k=g' + g.id, group: { id: g.id, name: gname, photo: g.avatar_url || null } });
        }
        return res.json({ success: true, on: true, arm, link: base + '&k=c', model: { name: models[0].name, photo: models[0].photo } });
    } catch (err) {
        logger.warn('[convite] comprador: ' + err.message);
        return res.json({ success: true, on: false });
    }
});

router.post('/buyer-invite/event', requireUser, async (req, res) => {
    try {
        if (req.user.anonymous) return res.json({ success: true });
        const step = String(req.body?.step || ''), arm = String(req.body?.arm || '');
        const cfg = await growth.config('buyer_invite');
        if (cfg.on) growth.note('buyer_invite', req.user.email, arm, step);
    } catch (_) {}
    return res.json({ success: true });
});

// Cartão do WhatsApp do convite de GRUPO (&k=g<id>): nome e capa do grupo.
// Capa com nudez pode marcar o domínio → o dono pode trocar por uma foto fixa no painel.
async function inviteGroupCard(groupId, req) {
    const { rows } = await db.query(`SELECT name, avatar_url FROM groups WHERE id = $1 AND active = true`, [groupId]);
    if (!rows[0]) return null;
    let img = null;
    try {
        const { rows: c } = await db.query(`SELECT value FROM gamification_config WHERE key = 'buyer_invite'`);
        const v = c[0]?.value || {};
        if (/^https:\/\//.test(String(v.card_image || ''))) img = String(v.card_image).slice(0, 500);
    } catch (_) {}
    return { title: require('./user-groups').groupDisplayName(rows[0].name, null, null), image: img || rows[0].avatar_url || null };
}

module.exports = router;
module.exports.loadConfig = loadConfig;
module.exports.inviteGroupCard = inviteGroupCard;
