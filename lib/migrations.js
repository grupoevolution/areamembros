/**
 * Auto-migrations — rodam no boot do servidor.
 *
 * Cada migration usa IF NOT EXISTS, então é segura de rodar várias vezes.
 * Quando você adiciona uma coluna/tabela nova, soma aqui — não precisa
 * mais entrar no console pra rodar init-db.js.
 */

const db = require('../db');
const { logger } = require('./logger');

const MIGRATIONS = [
    // Colunas novas em hero_slides (A/B test)
    `ALTER TABLE hero_slides ADD COLUMN IF NOT EXISTS variant_group VARCHAR(40)`,
    `ALTER TABLE hero_slides ADD COLUMN IF NOT EXISTS variant_weight INTEGER DEFAULT 100`,

    // Badge customizável por produto (texto + cor)
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS badge_text VARCHAR(40)`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS badge_color VARCHAR(20)`,

    // Dados ricos da tela de detalhe do produto (galeria extra, stats, urgência, CTA, reviews)
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS extra_data JSONB DEFAULT '{}'::jsonb`,

    // Flag de publicação — produto só aparece pro cliente quando is_published = true.
    // Default FALSE pra que produtos novos sem gateway/link fiquem em rascunho.
    // Produtos antigos (que já têm gateway) são marcados true logo abaixo.
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT false`,
    // Marca como publicado qualquer produto que JÁ tinha oferta vinculada
    // (estavam no ar antes dessa migration). Idempotente: só atualiza onde
    // ainda está false. Roda só uma vez efetivamente.
    `UPDATE products p
        SET is_published = true
        WHERE is_published = false
          AND EXISTS (SELECT 1 FROM product_offers po WHERE po.product_id = p.id)`,
    `CREATE INDEX IF NOT EXISTS idx_products_published ON products(is_published) WHERE is_published = true`,

    // tracking_events (eventos de comportamento do cliente)
    `CREATE TABLE IF NOT EXISTS tracking_events (
        id              BIGSERIAL PRIMARY KEY,
        event_type      VARCHAR(60) NOT NULL,
        customer_email  VARCHAR(255),
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        metadata        JSONB DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_type ON tracking_events(event_type)`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_product ON tracking_events(product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_email ON tracking_events(LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_date ON tracking_events(created_at DESC)`,

    // push_subscriptions (Web Push API)
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id              SERIAL PRIMARY KEY,
        customer_email  VARCHAR(255),
        endpoint        TEXT UNIQUE NOT NULL,
        p256dh          TEXT NOT NULL,
        auth            TEXT NOT NULL,
        user_agent      TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        last_used_at    TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_push_email ON push_subscriptions(LOWER(customer_email))`,

    // referrals (indicação viral via Telegram)
    `CREATE TABLE IF NOT EXISTS referrals (
        id              BIGSERIAL PRIMARY KEY,
        referrer_email  VARCHAR(255) NOT NULL,
        referrer_code   VARCHAR(40) NOT NULL,
        referred_email  VARCHAR(255),
        referred_telegram_id VARCHAR(60),
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        status          VARCHAR(20) DEFAULT 'pending',
        reward_desejos  INTEGER DEFAULT 0,
        reward_xp       INTEGER DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        converted_at    TIMESTAMPTZ,
        rewarded_at     TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(LOWER(referrer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals(referrer_code)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(status)`,

    // Produto em múltiplas esteiras — remove o UNIQUE(product_id) que prendia
    // 1 produto a 1 esteira só. Troca por UNIQUE(carousel_id, product_id):
    // mesmo produto pode estar em N esteiras, mas não duplica na MESMA esteira.
    // Idempotente: dropa (se existir) e recria sempre.
    `ALTER TABLE carousel_products DROP CONSTRAINT IF EXISTS carousel_products_product_id_key`,
    `ALTER TABLE carousel_products DROP CONSTRAINT IF EXISTS carousel_products_carousel_id_product_id_key`,
    `ALTER TABLE carousel_products ADD CONSTRAINT carousel_products_carousel_id_product_id_key UNIQUE (carousel_id, product_id)`,

    // Hero pode ser banner 100% visual — sem título e sem produto vinculado.
    // Remove os NOT NULL de product_id e title. DROP NOT NULL é idempotente.
    `ALTER TABLE hero_slides ALTER COLUMN product_id DROP NOT NULL`,
    `ALTER TABLE hero_slides ALTER COLUMN title DROP NOT NULL`,
    // Troca ON DELETE CASCADE por SET NULL: se o produto vinculado for deletado,
    // o hero vira banner visual em vez de sumir junto.
    `ALTER TABLE hero_slides DROP CONSTRAINT IF EXISTS hero_slides_product_id_fkey`,
    `ALTER TABLE hero_slides ADD CONSTRAINT hero_slides_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL`,

    // Remove as 3 esteiras de exemplo que vinham como seed do schema.
    // Só apaga se ainda estiverem VAZIAS (não destrói esteira que o admin populou).
    `DELETE FROM home_carousels
        WHERE title IN ('🔥 Em alta agora', 'Mais quentes hoje', 'Volte pra onde parou')
          AND NOT EXISTS (SELECT 1 FROM carousel_products cp WHERE cp.carousel_id = home_carousels.id)`,

    // ─────────────────────────────────────────────────────────────
    // Áudio em produtos — 1 áudio por produto, com toggle
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_url TEXT`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_title VARCHAR(120)`,
    // audio_autoplay: tocar o áudio sozinho ao abrir o produto (se o navegador
    // permitir) ou exigir o play do cliente. Default false (exige play).
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_autoplay BOOLEAN NOT NULL DEFAULT false`,

    // ─────────────────────────────────────────────────────────────
    // Chamadas de vídeo simuladas
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS video_calls (
        id                  SERIAL PRIMARY KEY,
        name                VARCHAR(120) NOT NULL,
        slug                VARCHAR(80) UNIQUE NOT NULL,
        category            VARCHAR(20) NOT NULL DEFAULT 'amostra',
        model_name          VARCHAR(120) NOT NULL,
        model_photo         TEXT,
        video_url           TEXT,
        redirect_link       TEXT,
        cta_text            VARCHAR(60),
        trigger_type        VARCHAR(20) NOT NULL DEFAULT 'on_login',
        trigger_delay_sec   INTEGER NOT NULL DEFAULT 5,
        active              BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_video_calls_active ON video_calls(active) WHERE active = true`,
    `CREATE INDEX IF NOT EXISTS idx_video_calls_trigger ON video_calls(trigger_type)`,

    // ─────────────────────────────────────────────────────────────
    // Chamada vinculada ao produto (produto-chamada)
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS video_call_id INTEGER REFERENCES video_calls(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_products_video_call ON products(video_call_id) WHERE video_call_id IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // FUNÍS — landing customizada por link de campanha
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS funnels (
        id                  SERIAL PRIMARY KEY,
        slug                VARCHAR(80) UNIQUE NOT NULL,
        name                VARCHAR(120) NOT NULL,
        description         TEXT,
        featured_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        video_call_id       INTEGER REFERENCES video_calls(id) ON DELETE SET NULL,
        active              BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnels_active ON funnels(active) WHERE active = true`,

    `CREATE TABLE IF NOT EXISTS funnel_visits (
        id              BIGSERIAL PRIMARY KEY,
        funnel_id       INTEGER NOT NULL REFERENCES funnels(id) ON DELETE CASCADE,
        funnel_slug     VARCHAR(80) NOT NULL,
        customer_email  VARCHAR(255),
        ip              VARCHAR(45),
        user_agent      TEXT,
        converted       BOOLEAN NOT NULL DEFAULT false,
        visited_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        converted_at    TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_slug ON funnel_visits(funnel_slug)`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_email ON funnel_visits(LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_date ON funnel_visits(visited_at DESC)`,

    // ─────────────────────────────────────────────────────────────
    // Chamada: CTA configur\u00e1vel no final (interno ao sistema)
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE video_calls ADD COLUMN IF NOT EXISTS cta_type VARCHAR(20) NOT NULL DEFAULT 'home'`,
    // cta_type: 'home' | 'calls_catalog' | 'product' | 'category' | 'external'
    `ALTER TABLE video_calls ADD COLUMN IF NOT EXISTS cta_target_id INTEGER`,
    // cta_target_id: id do produto ou categoria (depende de cta_type)

    // ─────────────────────────────────────────────────────────────
    // Hist\u00f3rico: chamadas vistas por cliente (n\u00e3o repete chamada)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS customer_call_history (
        id              BIGSERIAL PRIMARY KEY,
        customer_email  VARCHAR(255) NOT NULL,
        video_call_id   INTEGER NOT NULL REFERENCES video_calls(id) ON DELETE CASCADE,
        funnel_slug     VARCHAR(80),
        seen_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(customer_email, video_call_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_call_history_email ON customer_call_history(LOWER(customer_email))`,

    // ─────────────────────────────────────────────────────────────
    // Etapas do fun\u00edl (sequ\u00eancia de eventos p\u00f3s-login)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS funnel_steps (
        id              SERIAL PRIMARY KEY,
        funnel_id       INTEGER NOT NULL REFERENCES funnels(id) ON DELETE CASCADE,
        step_order      INTEGER NOT NULL DEFAULT 0,
        type            VARCHAR(30) NOT NULL,
        -- type: 'video_call' | 'notification' | 'open_product'
        delay_seconds   INTEGER NOT NULL DEFAULT 0,
        video_call_id   INTEGER REFERENCES video_calls(id) ON DELETE SET NULL,
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        title           VARCHAR(120),
        message         TEXT,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_steps_funnel ON funnel_steps(funnel_id, step_order)`,

    // ─────────────────────────────────────────────────────────────
    // M\u00faltiplos planos por produto (Basic, VIP, Premium, etc.)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS product_plans (
        id              SERIAL PRIMARY KEY,
        product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name            VARCHAR(80) NOT NULL,
        price           DECIMAL(10,2) NOT NULL DEFAULT 0,
        original_price  DECIMAL(10,2),
        badge           VARCHAR(40),
        benefits        TEXT,
        checkout_url    TEXT,
        is_recommended  BOOLEAN NOT NULL DEFAULT false,
        display_order   INTEGER NOT NULL DEFAULT 0,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_product_plans_product ON product_plans(product_id, display_order)`,

    // ─────────────────────────────────────────────────────────────
    // Índices p/ a rota /active-call — os NOT EXISTS por video_call_id
    // varriam tabela inteira sem índice (lentidão → timeout → 500 →
    // frontend tratava como sessão inválida → cliente caía no login).
    // products.video_call_id já tem idx_products_video_call acima.
    // ─────────────────────────────────────────────────────────────
    `CREATE INDEX IF NOT EXISTS idx_funnels_video_call ON funnels(video_call_id) WHERE video_call_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_steps_video_call ON funnel_steps(video_call_id) WHERE video_call_id IS NOT NULL`,
    // Lookup "cliente já viu essa chamada" — casa com o
    // SELECT ... WHERE LOWER(customer_email) = $1 AND video_call_id = $2.
    // Índice composto com a expressão LOWER() pra o planner usar direto.
    `CREATE INDEX IF NOT EXISTS idx_call_history_email_call ON customer_call_history(LOWER(customer_email), video_call_id)`,

    // ─────────────────────────────────────────────────────────────
    // Tipo de produto: 'content' (galeria vitalícia) ou 'video_call'
    // (chamada — cliente assiste 1 vez só, depois vê CTA de recompra).
    // Default 'content' pra não quebrar produtos legados.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type VARCHAR(20) NOT NULL DEFAULT 'content'`,
    // CHECK constraint via bloco DO/EXCEPTION (idempotente — ignora se já existe)
    `DO $migr$ BEGIN
        ALTER TABLE products ADD CONSTRAINT chk_product_type CHECK (product_type IN ('content','video_call'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,
    `CREATE INDEX IF NOT EXISTS idx_products_type ON products(product_type)`,
    // Backfill: produtos antigos com video_call_id vinculado viram 'video_call'.
    // Idempotente — só atualiza onde ainda está no default 'content'.
    `UPDATE products SET product_type = 'video_call'
        WHERE video_call_id IS NOT NULL AND product_type = 'content'`,

    // ─────────────────────────────────────────────────────────────
    // Recall messages — mensagens de recompra exibidas no acervo
    // depois que o cliente já consumiu uma vídeo-chamada.
    // Janela em dias (min_days/max_days) decide qual mensagem usar.
    // Suporta placeholder {modelo} substituído no servidor.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS recall_messages (
        id          SERIAL PRIMARY KEY,
        min_days    INTEGER NOT NULL DEFAULT 0,
        max_days    INTEGER,
        message     TEXT NOT NULL,
        active      BOOLEAN NOT NULL DEFAULT true,
        priority    INTEGER NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_recall_active ON recall_messages(active) WHERE active = true`,
    // Seed default: 1 mensagem cobrindo qualquer janela (min_days=0, max_days=NULL).
    // Garante que /library nunca renderize recall_message vazio na primeira semana.
    // Roda só 1x efetivamente: WHERE NOT EXISTS evita duplicar.
    `INSERT INTO recall_messages (min_days, max_days, message, priority, active)
        SELECT 0, NULL, 'Quer outra vídeo chamada com a {modelo}? 🔥', 0, true
        WHERE NOT EXISTS (SELECT 1 FROM recall_messages)`,

    // ─────────────────────────────────────────────────────────────
    // RECOMPRA DE VÍDEO-CHAMADA — cada compra = 1 nova oportunidade
    //
    // Antes:  customer_call_history UNIQUE(customer_email, video_call_id)
    //         → uma vez consumida, fica gravado pra sempre. Cliente recompra
    //           o produto e o /library continua retornando consumed=true.
    //
    // Agora:  amarra cada consumo ao user_access que liberou a chamada.
    //         Recompra → novo user_access → novo "slot" pra assistir.
    //
    // Registros legados ficam com user_access_id=NULL e seguem servindo
    // como histórico (NULL não conflita em UNIQUE no Postgres).
    // ─────────────────────────────────────────────────────────────

    // Adiciona 'replaced' ao CHECK de user_access.status pra marcar acessos
    // antigos quando o cliente recompra um produto do tipo video_call.
    // Drop idempotente (nome padrão gerado pelo Postgres) + recria.
    `ALTER TABLE user_access DROP CONSTRAINT IF EXISTS user_access_status_check`,
    `DO $migr$ BEGIN
        ALTER TABLE user_access ADD CONSTRAINT user_access_status_check
            CHECK (status IN ('active','refunded','chargeback','expired','manually_revoked','replaced'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,

    // Nova coluna em customer_call_history apontando pro user_access da compra.
    // NULLABLE — registros legados ficam NULL, novos sempre preenchem.
    `ALTER TABLE customer_call_history
        ADD COLUMN IF NOT EXISTS user_access_id INTEGER
        REFERENCES user_access(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_call_history_access
        ON customer_call_history(user_access_id)`,

    // Drop do UNIQUE antigo (nome gerado pelo Postgres).
    // Se o nome do constraint for diferente nesse banco (ex.: customizado),
    // o segundo DO/EXCEPTION garante que o novo seja criado mesmo assim.
    `ALTER TABLE customer_call_history
        DROP CONSTRAINT IF EXISTS customer_call_history_customer_email_video_call_id_key`,
    `DO $migr$ BEGIN
        ALTER TABLE customer_call_history
            ADD CONSTRAINT customer_call_history_unique_per_access
            UNIQUE (customer_email, video_call_id, user_access_id);
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,

    // Índice composto novo casando com o JOIN do /library
    // (LOWER(email), video_call_id, user_access_id).
    `CREATE INDEX IF NOT EXISTS idx_call_history_email_call_access
        ON customer_call_history(LOWER(customer_email), video_call_id, user_access_id)`,

    // Backfill: amarra registros legados (user_access_id = NULL) ao user_access
    // que existia quando o consumo aconteceu. Sem isso, o cliente legado teria
    // direito a 1 "vídeo grátis" porque NULL não conflita em UNIQUE no Postgres.
    //
    // Estratégia: pra cada cch sem user_access_id, pega o user_access do MESMO
    // (email, produto-da-chamada) cujo granted_at <= seen_at. Se houver mais de um,
    // usa o mais recente (último ativo na época). Se NÃO houver match (consumo
    // sem compra registrada — ex: chamada de funnel pré-compra), deixa NULL —
    // esse caso é raro e o cliente continua bloqueado pelo NULL no INSERT futuro
    // só se ele acabar comprando depois, que é o comportamento desejado.
    //
    // Idempotente: WHERE user_access_id IS NULL evita rodar 2x.
    `UPDATE customer_call_history cch
        SET user_access_id = sub.access_id
        FROM (
            SELECT DISTINCT ON (cch2.id) cch2.id AS cch_id, ua.id AS access_id
            FROM customer_call_history cch2
            JOIN products p ON p.video_call_id = cch2.video_call_id
            JOIN user_access ua
              ON ua.product_id = p.id
             AND LOWER(ua.email) = LOWER(cch2.customer_email)
             AND ua.granted_at <= cch2.seen_at
            WHERE cch2.user_access_id IS NULL
            ORDER BY cch2.id, ua.granted_at DESC
        ) sub
        WHERE cch.id = sub.cch_id
          AND cch.user_access_id IS NULL`,

    // ─────────────────────────────────────────────────────────────
    // E-MAILS PREMIUM (preview mode) — emails que veem o app como se
    // tivessem comprado todos os produtos publicados. Pra testar a
    // experiencia do cliente sem precisar pagar. Nao gravam consumo,
    // nao recebem recall, nao aparecem em metricas.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS preview_emails (
        id          SERIAL PRIMARY KEY,
        email       VARCHAR(255) NOT NULL UNIQUE,
        label       VARCHAR(120),
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_preview_emails_email_lower ON preview_emails(LOWER(email))`,

    // ─────────────────────────────────────────────────────────────
    // RECALL ROTATION (Fase C, mai/2026) — substitui janela em dias
    // pela rotacao global por bucket de tempo. min_days/max_days
    // viram lixo. display_order define ordem; intervalo global em
    // system_settings.recall_rotation_interval_minutes (default 30).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE recall_messages DROP COLUMN IF EXISTS min_days`,
    `ALTER TABLE recall_messages DROP COLUMN IF EXISTS max_days`,
    `ALTER TABLE recall_messages ADD COLUMN IF NOT EXISTS display_order INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_recall_order ON recall_messages(display_order, id) WHERE active = true`,

    // system_settings ja existe (schema.sql) com value JSONB. Insere o default
    // pra rotacao se ainda nao existir. JSONB aceita string com aspas.
    `INSERT INTO system_settings (key, value, description)
        VALUES ('recall_rotation_interval_minutes', '30'::jsonb,
                'Intervalo (em minutos) entre as mensagens de recompra no acervo. Bucket global por tempo, mesma mensagem pra todos os clientes na mesma janela.')
        ON CONFLICT (key) DO NOTHING`,

    // ─────────────────────────────────────────────────────────────
    // BUNNY STREAM — Collection lookup por produto (Fase D, mai/2026)
    //
    // Em vez de o admin colar 20 URLs uma a uma na galeria do produto,
    // ele coloca o (libraryId, collectionId) e o backend resolve a lista
    // de vídeos via API do Bunny. Fotos continuam coladas manualmente.
    //
    // bunny_library_id   — VARCHAR(20) (Bunny usa numérico mas tratamos
    //                       como string pra não amarrar futuros formatos).
    // bunny_collection_id — VARCHAR(60) (GUID-ish; deixamos folga).
    //
    // Índice parcial: só produtos que TÊM collection. Reduz tamanho.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS bunny_library_id VARCHAR(20)`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS bunny_collection_id VARCHAR(60)`,
    `CREATE INDEX IF NOT EXISTS idx_products_bunny_collection
        ON products(bunny_collection_id) WHERE bunny_collection_id IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // Fase E (mai/2026) — link Bunny direto na chamada do produto.
    //
    // Antes: produto-chamada precisava ter video_call_id apontando pra
    // uma entrada em `video_calls` (cadastrada pelo menu Remarketing).
    // Isso forçava duplicação: pra vender 1 chamada, o admin tinha que
    // criar a chamada em 2 lugares.
    //
    // Agora: o produto-chamada pode ter `direct_call_video_url` (link
    // Bunny colado direto). O backend monta o payload virtual em runtime.
    // `video_call_id` continua existindo (caso queira reusar uma chamada
    // do Remarketing) — direct_call_video_url tem prioridade quando
    // os dois estão preenchidos.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS direct_call_video_url TEXT`,

    // ─────────────────────────────────────────────────────────────
    // Fase F (mai/2026) — cinematografia da chamadinha vendida.
    //
    // Antes: o overlay de chamada usava a CAPA do produto (banner_url)
    // como foto da modelo. Isso confunde — capa é imagem comercial
    // de card de venda, não selfie íntima de "ligação".
    //
    // Agora: 3 campos opcionais por produto pra customizar o overlay:
    //   - call_photo_url:     foto da modelo durante a ligação
    //                         (fallback: banner_url)
    //   - call_ringing_text:  texto que pisca em "chamando"
    //                         (fallback: default do frontend)
    //   - call_ringtone_url:  MP3 do toque (fallback: silêncio)
    //
    // Só vale pra produto-chamadinha (direct_call_video_url). Modo
    // "reusar do Remarketing" (video_call_id) NÃO usa esses campos —
    // a tabela video_calls fica intacta. Fallback p/ null nesse caso.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS call_photo_url TEXT`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS call_ringing_text VARCHAR(120)`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS call_ringtone_url TEXT`,

    // ─────────────────────────────────────────────────────────────
    // Fase J2 (mai/2026) — SISTEMA DE BRINDES/PRESENTES
    //
    // Admin pode dar produtos de presente pra qualquer email, com prazo
    // de expiração opcional. Funciona como user_access "virtual": não
    // ocupa slot na tabela user_access (preserva integridade de vendas
    // reais — não conta em métricas, não gera webhook, não pode dar
    // refund), mas aparece pro cliente no /library com badge "BRINDE".
    //
    // Decisões:
    //   - email NÃO tem FK pra customers — admin pode dar pra email que
    //     ainda nem cadastrou (cliente vê o brinde ao logar pela 1ª vez).
    //   - product_id tem FK CASCADE — se produto for deletado, o brinde
    //     vai junto (não faz sentido brinde sem produto).
    //   - expires_at NULL = não expira (vitalício).
    //   - Lazy expiration: a query do /library filtra por expires_at>NOW().
    //     Sem cron — economiza 1 worker e zero risco de cron falhar.
    //   - status soft-delete: nunca DELETE real, sempre marca 'revoked'.
    //     Permite auditoria + recuperar acidente em segundos.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS gifts (
        id              SERIAL PRIMARY KEY,
        email           VARCHAR(255) NOT NULL,
        product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        label           VARCHAR(120),
        expires_at      TIMESTAMPTZ,
        granted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        granted_by      VARCHAR(120),
        status          VARCHAR(20) NOT NULL DEFAULT 'active',
        revoked_at      TIMESTAMPTZ,
        metadata        JSONB DEFAULT '{}'::jsonb
    )`,
    `DO $migr$ BEGIN
        ALTER TABLE gifts ADD CONSTRAINT chk_gifts_status
            CHECK (status IN ('active','expired','revoked'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,
    // Índice principal: busca por email no /library (sempre filtrado por active).
    `CREATE INDEX IF NOT EXISTS idx_gifts_email_active
        ON gifts(LOWER(email)) WHERE status = 'active'`,
    // Índice secundário pra expiração lazy (filtragem rápida no JOIN do /library).
    `CREATE INDEX IF NOT EXISTS idx_gifts_expires
        ON gifts(expires_at) WHERE status = 'active' AND expires_at IS NOT NULL`,
    // Índice pro painel admin (listar por produto).
    `CREATE INDEX IF NOT EXISTS idx_gifts_product ON gifts(product_id)`,

    // ─────────────────────────────────────────────────────────────
    // customer_call_history.gift_id — pra brindes de vídeo-chamada
    // amarrarem consumo do mesmo jeito que user_access.
    //
    // UNIQUE atualizada: o consumo é único por TUPLA
    //   (email, video_call_id, user_access_id, gift_id)
    // Como NULL não conflita em UNIQUE no Postgres, isso significa:
    //   - Compra normal: gift_id=NULL, ua_id=N → unique por compra.
    //   - Brinde:         gift_id=N, ua_id=NULL → unique por brinde.
    //   - 2 compras + 1 brinde do mesmo produto = 3 slots independentes.
    //
    // Mantém o constraint antigo (sem gift_id) — Postgres permite múltiplos
    // UNIQUEs e a aplicação só insere via ON CONFLICT do novo. Mas pra
    // limpeza, dropamos o antigo se existir e plantamos o novo.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE customer_call_history
        ADD COLUMN IF NOT EXISTS gift_id INTEGER
        REFERENCES gifts(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_call_history_gift
        ON customer_call_history(gift_id) WHERE gift_id IS NOT NULL`,
    // Drop do UNIQUE antigo (sem gift_id) e cria o novo (com gift_id).
    // Em Postgres, NULL não conflita em UNIQUE, então o novo cobre os 2 casos
    // (compra e brinde) com 1 constraint só.
    `ALTER TABLE customer_call_history
        DROP CONSTRAINT IF EXISTS customer_call_history_unique_per_access`,
    `DO $migr$ BEGIN
        ALTER TABLE customer_call_history
            ADD CONSTRAINT customer_call_history_unique_per_slot
            UNIQUE (customer_email, video_call_id, user_access_id, gift_id);
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,

    // ─────────────────────────────────────────────────────────────
    // Fase K2 (mai/2026) — BRINDES EM MASSA + LINK MÁGICO
    //
    // 1) UNICIDADE VITALÍCIA POR (email, product_id):
    //    Antes (J2): a checagem era em JS (SELECT antes de INSERT) e o índice
    //    só protegia o caso "active+não-expirado". Em massa com ON CONFLICT
    //    isso fica frágil — race window + risco de duplicar pra um mesmo email.
    //    Agora: índice ÚNICO PARCIAL incluindo 'active' e 'expired' (tudo
    //    menos 'revoked'). Significa: 1 email + 1 produto = 1 brinde "que
    //    contou" pra sempre, exceto se o admin REVOGAR (revoked não conta).
    //    Tudo no nível do banco → ON CONFLICT DO NOTHING vira atômico,
    //    INSERT em paralelo vira seguro. Idempotente: IF NOT EXISTS.
    `CREATE UNIQUE INDEX IF NOT EXISTS gifts_unique_active_per_email_product
        ON gifts (LOWER(email), product_id)
        WHERE status != 'revoked'`,

    // 2) CAMPANHAS DE BRINDE (link mágico). Admin cria um código (slug),
    //    manda no Telegram/grupo, qualquer um que logar com aquele código
    //    em mãos ganha o brinde automaticamente no primeiro login.
    //    - code: identifica a campanha na URL (?campanha=CODE).
    //    - max_redemptions: limite total (NULL = ilimitado).
    //    - campaign_expires_at: quando o LINK deixa de funcionar (NULL = sempre).
    //    - expires_in_hours: duração do brinde que cada redemption cria (NULL = vitalício).
    `CREATE TABLE IF NOT EXISTS gift_campaigns (
        id                  SERIAL PRIMARY KEY,
        code                VARCHAR(40) NOT NULL UNIQUE,
        product_id          INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        expires_in_hours    INTEGER,
        campaign_expires_at TIMESTAMPTZ,
        max_redemptions     INTEGER,
        redemptions_count   INTEGER NOT NULL DEFAULT 0,
        label               VARCHAR(120),
        active              BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by          VARCHAR(120)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_campaigns_code_active
        ON gift_campaigns(code) WHERE active = true`,
    `CREATE INDEX IF NOT EXISTS idx_campaigns_product ON gift_campaigns(product_id)`,

    // 3) AUDITORIA DE RESGATES — pra saber quem resgatou cada campanha,
    //    quando, e qual brinde foi gerado (ou pulado por já ter o brinde).
    //    gift_id pode ser NULL: quando o cliente já tinha o brinde do produto
    //    (ON CONFLICT pulou). Mesmo nesse caso a gente conta a tentativa pra
    //    o admin ter visão real ("X cliques no link, Y geraram brinde novo").
    `CREATE TABLE IF NOT EXISTS gift_campaign_redemptions (
        id              SERIAL PRIMARY KEY,
        campaign_id     INTEGER NOT NULL REFERENCES gift_campaigns(id) ON DELETE CASCADE,
        email           VARCHAR(255) NOT NULL,
        gift_id         INTEGER REFERENCES gifts(id) ON DELETE SET NULL,
        skipped         BOOLEAN NOT NULL DEFAULT false,
        redeemed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_redemp_campaign ON gift_campaign_redemptions(campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_redemp_email ON gift_campaign_redemptions(LOWER(email))`,
    // Anti-double-redeem por email: o cliente só conta UMA VEZ por campanha.
    // Se ele recarregar o link e logar de novo, não infla redemptions_count.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_redemp_unique_campaign_email
        ON gift_campaign_redemptions(campaign_id, LOWER(email))`,

    // ─────────────────────────────────────────────────────────────
    // Fase L (mai/2026) — LUCRO LÍQUIDO POR VENDA
    //
    // sale_amount = BRUTO (o que cliente pagou)
    // net_amount  = LÍQUIDO (o que cai pro produtor)
    //
    // Kirvano: extraído de fiscal.commission (validado em produção no Orion).
    // ⚠ fiscal.net_value é ENGANOSO — Kirvano coloca o BRUTO lá. Não usar.
    //
    // Vendas pré-Fase L têm net_amount=NULL. Dashboard usa o filtro
    // WHERE net_amount IS NOT NULL pra não inflar histórico chutando %.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE user_access ADD COLUMN IF NOT EXISTS net_amount NUMERIC(10,2)`,
    `CREATE INDEX IF NOT EXISTS idx_user_access_granted_at_net
        ON user_access(granted_at DESC) WHERE net_amount IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // Fase L5 (mai/2026) — ENGAJAMENTO (heartbeat de presença)
    //
    // last_seen_at: atualizado a cada heartbeat do cliente (60s no front).
    //   - "online agora" = last_seen_at > NOW() - 5 min
    //   - "acessos hoje" = COUNT(distinct) com last_seen_at >= hoje
    // session_count: incrementa quando o heartbeat chega APÓS gap > 30 min.
    //   Pragmatismo: evita tabela customer_sessions separada (overkill MVP).
    //   Se precisar de granularidade tipo "duração média de sessão",
    //   aí vale criar tabela própria.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`,
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS session_count INTEGER DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_customers_last_seen
        ON customers(last_seen_at DESC) WHERE last_seen_at IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // Fase L13.2 (mai/2026) — Separacao AQUISICAO vs LTV
    //
    // Danilo opera 2 fluxos distintos:
    //   AQUISICAO: cliente vem de tráfego pago Meta Ads, cai em checkout
    //     Kirvano com frontend (29,99 / 49,99) + ate 2 bumps (19,90 / 9,99).
    //     Essa venda eh "custo coberto pelo Orion" — nao deveria poluir
    //     o painel da area de membros.
    //   LTV: cliente JA dentro do app compra produtos extras (recompra de
    //     vc, chamadinhas, etc). Esse eh o lucro adicional puro.
    //
    // is_acquisition: marca a oferta como "venda de aquisicao" — sera
    //   excluida dos dashboards de LTV (Analise de Lucro, Top Produtos,
    //   LTV vitalicio) e listada num bloco separado "Performance Frontends".
    //
    // acquisition_role: 'frontend' (venda principal) ou 'bump' (order bump).
    //   So faz sentido quando is_acquisition=true. Usado pra calcular take
    //   rate dos bumps (% de bump 1 / total de frontends).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE product_offers ADD COLUMN IF NOT EXISTS is_acquisition BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE product_offers ADD COLUMN IF NOT EXISTS acquisition_role VARCHAR(20)`,
    `DO $migr$ BEGIN
        ALTER TABLE product_offers ADD CONSTRAINT chk_acquisition_role
            CHECK (acquisition_role IS NULL OR acquisition_role IN ('frontend','bump'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $migr$`,
    // Index parcial: so ofertas marcadas como aquisicao. Usado nos cards
    // "Performance Frontends" e nos JOINs de filtragem do painel LTV.
    `CREATE INDEX IF NOT EXISTS idx_product_offers_acquisition
        ON product_offers(is_acquisition, acquisition_role)
        WHERE is_acquisition = true`,

    // ─────────────────────────────────────────────────────────────
    // Fase Prévia (jun/2026) — GALERIA DE PRÉVIA POR PRODUTO
    //
    // preview_enabled: liga a galeria de prévia pública do produto. Quando
    //   true, quem NÃO comprou vê a galeria — mídias marcadas como amostra
    //   aparecem nítidas, o resto aparece borrado (CSS) com cadeado → popup
    //   de compra. Default false: produto sem prévia se comporta como hoje.
    // product_media.is_locked: por mídia, define se é amostra livre (false)
    //   ou bloqueada (true). Default true (mídia nova entra bloqueada).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS preview_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE product_media ADD COLUMN IF NOT EXISTS is_locked BOOLEAN NOT NULL DEFAULT true`,

    // ─────────────────────────────────────────────────────────────
    // Funil 2.0 (jun/2026) — notificação com destino + push server-side
    //
    // funnel_steps.link_url: pra onde o clique na notificação leva
    //   (URL externa ou caminho interno). product_id continua valendo
    //   pra "abrir produto".
    // funnel_steps.type ganha o valor 'push': notificação web push
    //   enviada PELO SERVIDOR no horário agendado — chega mesmo com o
    //   app fechado (re-engajamento de lead que saiu).
    // funnel_scheduled_pushes: fila de envio. Criada quando o lead
    //   converte (digita o e-mail no funil). Worker (lib/push-worker.js)
    //   processa a cada 60s. Venda aprovada cancela os pendentes do
    //   e-mail (lead virou cliente — sai da sequência de venda).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE funnel_steps ADD COLUMN IF NOT EXISTS link_url TEXT`,
    `CREATE TABLE IF NOT EXISTS funnel_scheduled_pushes (
        id              SERIAL PRIMARY KEY,
        funnel_id       INTEGER REFERENCES funnels(id) ON DELETE CASCADE,
        step_id         INTEGER REFERENCES funnel_steps(id) ON DELETE CASCADE,
        customer_email  VARCHAR(255) NOT NULL,
        title           VARCHAR(120) NOT NULL,
        message         TEXT,
        url             TEXT,
        send_at         TIMESTAMPTZ NOT NULL,
        status          VARCHAR(20) NOT NULL DEFAULT 'pending',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        sent_at         TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sched_pushes_due ON funnel_scheduled_pushes(status, send_at) WHERE status = 'pending'`,
    `CREATE INDEX IF NOT EXISTS idx_sched_pushes_email ON funnel_scheduled_pushes(LOWER(customer_email))`,
    // Evita fila duplicada se o lead converter 2x no mesmo funil
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_sched_push_step_email ON funnel_scheduled_pushes(step_id, LOWER(customer_email))`,

    // ─────────────────────────────────────────────────────────────
    // Funil 2.0b — DESTINO DE ENTRADA do funil
    //
    // entry_type: pra onde o cliente cai ao abrir /f/slug:
    //   'home'     → home do app (comportamento antigo)
    //   'product'  → direto na página do produto (entry_product_id)
    //   'category' → Explore filtrado na categoria (entry_category_id);
    //                entry_product_id opcional = produto EM FOCO (1º do grid)
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS entry_type VARCHAR(20) NOT NULL DEFAULT 'home'`,
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS entry_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL`,
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS entry_category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL`,

    // ─────────────────────────────────────────────────────────────
    // CHAT (jun/2026) — conversas estilo WhatsApp com roteiro (substitui
    // o Typebot). Fase 1: página de teste /chat-lab.
    //
    // chats: a PERSONA (nome, foto, seção da lista, acesso).
    //   access: 'free' (aberto) | 'vip' (bloqueado — exige o produto vinculado)
    //   reply_mode: quem pode mandar texto: 'vip' | 'all' | 'none'
    //   allow_photo: cliente VIP pode mandar foto
    // chat_steps: o ROTEIRO em blocos ordenados.
    //   type: text | audio | image | view_once_image | view_once_video
    //       | buttons | wait_input | cta
    //   step_key: rótulo do bloco (alvo de pulo dos botões)
    //   buttons: JSONB [{label, goto}] — goto = step_key destino (vazio = próximo)
    //   typing_ms: tempo de "digitando..." antes da mensagem aparecer
    // chat_sessions: 1 por (chat, cliente). Cliente = email logado OU
    //   visitor_id anônimo do localStorage (mesclado quando logar).
    //   awaiting: 'buttons' | 'input' | NULL (fim/aguardando roteiro)
    // chat_messages: histórico no SERVIDOR (admin lê as respostas dos leads).
    //   viewed_at: visualização única consumida (mídia não é re-entregue).
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS chats (
        id              SERIAL PRIMARY KEY,
        name            VARCHAR(80) NOT NULL,
        avatar_url      TEXT,
        section         VARCHAR(60) NOT NULL DEFAULT 'Minhas conversas',
        status_label    VARCHAR(40) NOT NULL DEFAULT 'online',
        show_online     BOOLEAN NOT NULL DEFAULT true,
        access          VARCHAR(20) NOT NULL DEFAULT 'free',
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        checkout_url    TEXT,
        reply_mode      VARCHAR(20) NOT NULL DEFAULT 'vip',
        allow_photo     BOOLEAN NOT NULL DEFAULT false,
        display_order   INTEGER NOT NULL DEFAULT 0,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS chat_steps (
        id              SERIAL PRIMARY KEY,
        chat_id         INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        step_order      INTEGER NOT NULL DEFAULT 0,
        step_key        VARCHAR(40),
        type            VARCHAR(30) NOT NULL DEFAULT 'text',
        content         TEXT,
        media_url       TEXT,
        buttons         JSONB,
        link_url        TEXT,
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        typing_ms       INTEGER NOT NULL DEFAULT 1200,
        goto_key        VARCHAR(40),
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_steps_chat ON chat_steps(chat_id, step_order)`,
    `CREATE TABLE IF NOT EXISTS chat_sessions (
        id              SERIAL PRIMARY KEY,
        chat_id         INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        customer_email  VARCHAR(255),
        visitor_id      VARCHAR(64),
        current_order   INTEGER NOT NULL DEFAULT 0,
        awaiting        VARCHAR(20),
        variables       JSONB NOT NULL DEFAULT '{}',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_sessions_email ON chat_sessions(chat_id, LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_chat_sessions_visitor ON chat_sessions(chat_id, visitor_id)`,
    `CREATE TABLE IF NOT EXISTS chat_messages (
        id              SERIAL PRIMARY KEY,
        session_id      INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        sender          VARCHAR(10) NOT NULL DEFAULT 'bot',
        type            VARCHAR(30) NOT NULL DEFAULT 'text',
        content         TEXT,
        media_url       TEXT,
        meta            JSONB,
        step_id         INTEGER,
        viewed_at       TIMESTAMPTZ,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id)`,

    // ─────────────────────────────────────────────────────────────
    // CHAT — bloco "Esperar" (delay) + continuação server-side + não-lidas
    //
    // chat_steps.delay_seconds: duração do bloco 'delay' (até 7 dias). Ao
    //   chegar nele o roteiro PAUSA; um worker (lib/chat-worker.js) retoma
    //   no horário — mesmo com o app fechado — e dispara push da mensagem.
    // chat_sessions.resume_at: quando retomar (awaiting='delay').
    // chat_sessions.last_seen_at: marca o que o cliente já leu (contador
    //   de não-lidas na lista e na aba Conversas).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS delay_seconds INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS resume_at TIMESTAMPTZ`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`,
    `CREATE INDEX IF NOT EXISTS idx_chat_sessions_resume ON chat_sessions(resume_at) WHERE awaiting = 'delay'`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 2-5 (jun/2026)
    //  city_fallback: texto de {cidade} quando o IP não resolve cidade.
    //  gate_media: tocar pra ver mídia exige e-mail + instalar PWA (funil principal).
    //  call_video_call_id: chamada vinculada (VIP atende; não-VIP vê borrado 1x).
    //  trigger_product_ids: pós-compra — venda desses produtos inicia o roteiro.
    //  chat_sessions: ip + city (resolvidos 1x), call_seen_at (não-VIP já viu).
    //  funnels.entry_type ganha 'chat'/'chat_list' + entry_chat_id (cai numa conversa).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS city_fallback VARCHAR(60) NOT NULL DEFAULT 'sua região'`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS gate_media BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS call_video_call_id INTEGER REFERENCES video_calls(id) ON DELETE SET NULL`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS trigger_product_ids JSONB`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS ip VARCHAR(45)`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS city VARCHAR(80)`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS call_seen_at TIMESTAMPTZ`,
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS entry_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 6 (jun/2026) — "TapBot": digitação controlada pelo roteiro
    //
    // chats.input_mode: 'always' (barra de digitar sempre visível, padrão antigo)
    //   | 'gated' (a barra fica ESCONDIDA e só aparece quando o roteiro libera —
    //   nos blocos "Esperar cliente digitar" ou botões com allow_input). É o
    //   comportamento estilo Typebot/TapBot pros chats de tráfego direto.
    // chat_steps.allow_input: no bloco de BOTÕES, deixa o cliente também DIGITAR
    //   uma resposta livre (digitar OU clicar), igual no TapBot.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS input_mode VARCHAR(20) NOT NULL DEFAULT 'always'`,
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS allow_input BOOLEAN NOT NULL DEFAULT false`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 7 (jun/2026) — visualização única estilo "story" (auto-fecha)
    //
    // chat_steps.view_seconds: por quantos segundos a mídia de visualização
    //   única fica aberta antes de fechar SOZINHA (igual story). 0 = usar o
    //   padrão global (gamification_config.chat_config.view_once_seconds, def 7).
    //   Depois que fecha, não vê de novo (mesma regra do viewed_at).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS view_seconds INTEGER NOT NULL DEFAULT 0`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 8 (jun/2026) — STATUS (stories) + gatilhos
    //
    // chat_status: posts efêmeros da modelo (foto/vídeo/texto) que aparecem
    //   numa fileira de "stories" no topo da lista de conversas. Expiram em 24h.
    //   reply_goto_key (gatilho): quando o cliente RESPONDE este status, a
    //   resposta cai na conversa e o roteiro PULA pro bloco com esse rótulo —
    //   a modelo "reage" ao que ele falou no status.
    // chat_status_views: quem já viu cada status (anel de "não visto" na fileira).
    // chats.call_goto_key (gatilho): quando o cliente LIGA pra modelo, depois da
    //   tela de chamada o roteiro pula pro bloco com esse rótulo (a "reação" da
    //   ligação — ex: "vi que você me ligou 🥺").
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS chat_status (
        id              SERIAL PRIMARY KEY,
        chat_id         INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        type            VARCHAR(10) NOT NULL DEFAULT 'image',
        media_url       TEXT,
        caption         VARCHAR(300),
        bg_color        VARCHAR(20),
        reply_goto_key  VARCHAR(40),
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at      TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours')
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_status_chat ON chat_status(chat_id, expires_at)`,
    // status FIXADO (04/12): aparece em 1º na fileira (logo depois das lives) até vencer
    `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS pinned BOOLEAN DEFAULT false`,
    `CREATE TABLE IF NOT EXISTS chat_status_views (
        id              BIGSERIAL PRIMARY KEY,
        status_id       INTEGER NOT NULL REFERENCES chat_status(id) ON DELETE CASCADE,
        customer_email  VARCHAR(255),
        visitor_id      VARCHAR(64),
        viewed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_status_view ON chat_status_views(status_id, COALESCE(LOWER(customer_email),''), COALESCE(visitor_id,''))`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS call_goto_key VARCHAR(40)`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 10 (jun/2026) — construtor visual (canvas de funil)
    // chats.graph: layout do construtor visual (posições de grupos/nós, zoom,
    //   pan). O roteiro em si continua em chat_steps (motor reaproveitado); o
    //   graph é só a "cara" visual. JSON livre, default vazio.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS graph JSONB`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 11 (jun/2026) — ROTINA DE STATUS (agenda semanal)
    // chat_status_schedule: o admin monta uma semana (dias + horário) e o worker
    //   posta o status sozinho no horário (cria um chat_status que expira em 24h).
    //   weekdays: array de inteiros 0=Dom..6=Sáb (horário de Brasília, UTC-3).
    //   last_posted_date: trava pra não postar 2x no mesmo dia.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS chat_status_schedule (
        id              SERIAL PRIMARY KEY,
        chat_id         INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        weekdays        JSONB NOT NULL DEFAULT '[]',
        post_time       VARCHAR(5) NOT NULL DEFAULT '09:00',
        type            VARCHAR(10) NOT NULL DEFAULT 'image',
        media_url       TEXT,
        caption         VARCHAR(300),
        bg_color        VARCHAR(20),
        reply_goto_key  VARCHAR(40),
        expires_hours   INTEGER NOT NULL DEFAULT 24,
        active          BOOLEAN NOT NULL DEFAULT true,
        last_posted_date DATE,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_status_schedule_chat ON chat_status_schedule(chat_id)`,
    // 03/12/2026 — broadcast do painel espalhado + agendado (worker envia)
    `CREATE TABLE IF NOT EXISTS push_broadcasts (
        id SERIAL PRIMARY KEY, title VARCHAR(100) NOT NULL, body VARCHAR(200) NOT NULL,
        url TEXT, icon TEXT, audience VARCHAR(20) NOT NULL DEFAULT 'all',
        send_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), spread_min INTEGER NOT NULL DEFAULT 60,
        status VARCHAR(15) NOT NULL DEFAULT 'scheduled', targets INTEGER, sent INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_push_broadcasts_due ON push_broadcasts(status, send_at)`,
    `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS link_url TEXT`,
    `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS link_label VARCHAR(40)`,
    `ALTER TABLE chat_status_schedule ADD COLUMN IF NOT EXISTS link_url TEXT`,
    `ALTER TABLE chat_status_schedule ADD COLUMN IF NOT EXISTS link_label VARCHAR(40)`,
    `ALTER TABLE chat_status_schedule ADD COLUMN IF NOT EXISTS pinned BOOLEAN DEFAULT false`,
    // de qual agendamento o status veio (excluir o agendamento tira do ar SÓ os dele)
    `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS schedule_id INTEGER`,

    // Novos chats começam com a barra de digitar ESCONDIDA (estilo TapBot) — só
    // aparece quando o roteiro libera. Chats antigos mantêm o que já está salvo.
    `ALTER TABLE chats ALTER COLUMN input_mode SET DEFAULT 'gated'`,

    // chats.tag: etiqueta curta ao lado do nome no topo da conversa (ex: "morena").
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS tag VARCHAR(30)`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 12 (jun/2026) — FLUXOS POR GATILHO
    // Cada modelo deixa de ter UM roteiro só e passa a ter VÁRIOS fluxos
    // independentes, um por gatilho:
    //   'open'         → Abre conversa (o roteiro inicial)
    //   'status_reply' → Respondeu um status
    //   'call'         → Tentou ligar pra modelo
    //   'inactive'     → Ficou inativo (sumiço) [futuro]
    // chat_steps.flow: a qual fluxo o bloco pertence (default 'open').
    // chat_sessions.current_flow: qual fluxo está rodando agora (pra retomar
    //   delays/botões no fluxo certo).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS flow VARCHAR(20) NOT NULL DEFAULT 'open'`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS current_flow VARCHAR(20) NOT NULL DEFAULT 'open'`,
    `CREATE INDEX IF NOT EXISTS idx_chat_steps_flow ON chat_steps(chat_id, flow, step_order)`,

    // CHAT — gate POR BLOCO: a mídia 1x deste bloco exige e-mail + instalar pra
    // abrir (em vez do gate global da persona). Permite escolher qual foto/vídeo
    // é a "isca". chat.gate_media continua valendo como "gate global".
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS gate BOOLEAN NOT NULL DEFAULT false`,

    // ─────────────────────────────────────────────────────────────
    // CHAT Fase 13 (jun/2026) — MOTOR DE CONVERSAS
    // chats.auto_start_minutes: a modelo manda a 1ª mensagem SOZINHA X minutos
    //   depois que o cliente entra no app (sem precisar abrir a conversa). 0 =
    //   só começa quando ele abrir. Permite escalonar: Gaby em 1min, Bia em 5min.
    //   Vale também pra chat VIP (a mensagem chega e aparece BORRADA na lista).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS auto_start_minutes INTEGER NOT NULL DEFAULT 0`,

    // CHAT — botão de oferta (CTA): cor configurável + "esperar abrir" na 1x.
    //  chat_steps.cta_color: cor do botão de link (verde/vermelho/etc).
    //  chat_steps.wait_open: bloco de mídia 1x PAUSA o fluxo até o cliente abrir.
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS cta_color VARCHAR(20)`,
    `ALTER TABLE chat_steps ADD COLUMN IF NOT EXISTS wait_open BOOLEAN NOT NULL DEFAULT false`,

    // ─────────────────────────────────────────────────────────────
    // Ajustes jun/2026 — botão "Enviar mensagem" no produto + chat oculto
    //
    // products.chat_button_*: na tela do produto, abaixo do áudio, um botão
    //   "Enviar mensagem" (estilo WhatsApp, sem logo) que abre uma conversa.
    //   chat_button_enabled liga/desliga; chat_button_chat_id é o chat de
    //   destino; chat_button_label é o texto (default "Enviar mensagem").
    // chats.listed: se false, a conversa NÃO aparece na lista de Conversas,
    //   mas continua acessível por deep-link / pelo botão do produto.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS chat_button_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS chat_button_chat_id INTEGER`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS chat_button_label VARCHAR(60)`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT true`,

    // chat_notify_on_open: ao ABRIR a tela do produto, a modelo "manda mensagem"
    //   — dispara o banner in-app (foto + nome + "enviou uma mensagem") e inicia
    //   a conversa do chat_button_chat_id (fica salva no histórico mesmo sem clique).
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS chat_notify_on_open BOOLEAN NOT NULL DEFAULT false`,

    // Timeline do funil — passos novos: 'chat' (inicia conversa) e 'navigate'.
    //   funnel_steps.chat_id: conversa que o passo 'chat' inicia/aponta.
    `ALTER TABLE funnel_steps ADD COLUMN IF NOT EXISTS chat_id INTEGER`,

    // Entrega in-app de venda aprovada (aditivo ao WhatsApp):
    //   chats.is_support: marca O chat de Suporte/entrega (recebe as mensagens
    //     de pós-compra). Só um deve ficar marcado.
    //   products.post_purchase_*: conteúdo que o Suporte entrega ao comprar:
    //     mensagem ({nome}/{produto}), link de acesso (grupo) e recomendados
    //     manuais (cross-sell) como IDs de produto.
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS is_support BOOLEAN NOT NULL DEFAULT false`,
    // notifications.product_id: notificação de campanha pode apontar pra um produto
    //   → usa a CAPA dele como imagem do banner e leva pro produto ao clicar.
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS product_id INTEGER`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS post_purchase_message TEXT`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS post_purchase_link TEXT`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS post_purchase_recommended_ids JSONB`,

    // ─────────────────────────────────────────────────────────────
    // STORIES VIP (jun/2026) — "close friends" pago por modelo
    //
    // chat_status.is_vip: marca o story como exclusivo de assinante. Quem NÃO
    //   pagou o produto de stories da modelo vê o story BORRADO (vídeo segue
    //   rodando com áudio) + banner de "vira assinante". Pagou → libera TODOS
    //   os stories VIP daquela modelo.
    // chats.story_vip_product_id / story_vip_checkout_url: o produto que
    //   desbloqueia os stories VIP DAQUELA modelo (independente do produto da
    //   Conversa VIP). Mapeado por user_access/gifts do e-mail logado, igual
    //   ao resto do sistema de acesso. checkout_url é o link de pagamento.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS is_vip BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE chat_status_schedule ADD COLUMN IF NOT EXISTS is_vip BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS story_vip_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS story_vip_checkout_url TEXT`,

    // ─────────────────────────────────────────────────────────────
    // EXPLORAR / TIKTOK (jun/2026) — feed vertical de vídeos
    //
    // explore_videos: cada vídeo do feed. Reaproveita a integração Bunny já
    //   existente: o admin cola a URL Bunny (ou library+guid) e o backend
    //   resolve HLS/thumbnail em runtime. position define a ordem; active
    //   liga/desliga. likes_seed é o número de curtidas EXIBIDO (cosmético —
    //   curtir é client-side, não persiste, conforme decidido).
    // O acesso ilimitado ao feed é destravado pelo produto configurado em
    //   gamification_config.explore_config (product_id/checkout_url). Antes
    //   disso o cliente vê só N vídeos grátis (free_limit) e, se não instalou
    //   o PWA, só pwa_gate_after vídeos.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS explore_videos (
        id              SERIAL PRIMARY KEY,
        caption         VARCHAR(300),
        creator_name    VARCHAR(120),
        video_url       TEXT,
        bunny_library_id VARCHAR(20),
        bunny_video_id  VARCHAR(60),
        hls_url         TEXT,
        thumbnail_url   TEXT,
        likes_seed      INTEGER NOT NULL DEFAULT 0,
        position        INTEGER NOT NULL DEFAULT 0,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_explore_videos_active ON explore_videos(active, position) WHERE active = true`,

    // Config do Explorar (limite grátis, gate de PWA, produto de desbloqueio).
    // Guardado em gamification_config (key-value JSONB) pra reaproveitar o
    // /app-config. ON CONFLICT DO NOTHING: roda só 1x.
    `INSERT INTO gamification_config (key, value, description) VALUES
        ('explore_config', '{
            "enabled": false,
            "free_limit": 15,
            "pwa_gate_after": 2,
            "product_id": null,
            "checkout_url": null,
            "paywall_title": "Continue assistindo",
            "paywall_text": "Você já viu o grátis. O resto é só pra VIP 🔥",
            "paywall_cta": "QUERO SER VIP"
        }'::jsonb, 'Configuração do feed Explorar/TikTok')
        ON CONFLICT (key) DO NOTHING`,

    // Config do gate de PWA (quais ações exigem instalar o app). Tudo
    // ligável/desligável aqui. Default: stories e mídia 1x do chat ligados.
    `INSERT INTO gamification_config (key, value, description) VALUES
        ('pwa_gate_config', '{
            "gate_stories": true,
            "gate_view_once": true,
            "gate_explore": true,
            "title": "Falta um passo",
            "text": "Instale o app na tela inicial pra ver esse conteúdo."
        }'::jsonb, 'Quais ações exigem instalar o PWA (gate global)')
        ON CONFLICT (key) DO NOTHING`,

    // Oferta (de R$49,90 por R$19,90) + copy do paywall do feed Vídeos — aplica
    // nos installs que já têm a config. Idempotente: só roda enquanto offer_price
    // ainda não existe no JSON (não sobrescreve edições futuras do admin).
    `UPDATE gamification_config
        SET value = value || '{
            "offer_original_price": 49.90,
            "offer_price": 19.90,
            "offer_note": "acesso vitalício · 1 pagamento",
            "paywall_title": "Você já viu o grátis 🔥",
            "paywall_text": "Libera o feed completo agora — sem limite. As que mais bombam tão te esperando do outro lado.",
            "paywall_cta": "QUERO ACESSO VIP"
        }'::jsonb
        WHERE key = 'explore_config' AND NOT (value ? 'offer_price')`,

    // ─────────────────────────────────────────────────────────────
    // PAYWALL ÚNICO DO CHAT (jul/2026)
    // products.is_chat_plan: marca O produto "Assinatura do Chat" — fica FORA
    //   do catálogo/Home/biblioteca e das listas do admin; é editado pela
    //   seção Chat ao vivo do painel. Todos os chats VIP (e o bloco 🔒 Paywall
    //   do roteiro) usam ele por padrão: comprou qualquer plano = destrava
    //   todas as conversas.
    // chat_sessions.paywalled_at: o roteiro passou pelo bloco 'paywall' —
    //   dali em diante digitar exige assinatura (mensagem "não entregue" + popup).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS is_chat_plan BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS paywalled_at TIMESTAMPTZ`,

    // ─────────────────────────────────────────────────────────────
    // FUNIL: etapa 'show_chat' (jul/2026) — revela uma conversa OCULTA
    // (listed=false) na lista do lead SEM mandar mensagem nem notificação.
    // chat_sessions.revealed_at marca a revelação por lead: a lista inclui
    // chats ocultos com sessão revelada (além dos com mensagem).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS revealed_at TIMESTAMPTZ`,

    // ─────────────────────────────────────────────────────────────
    // PRESSEL (jul/2026) — página de pré-venda OPCIONAL por funil (/p/:slug)
    // pra rodar em anúncio: visual de app de conversas (modelos reais), nada
    // automático (crawler do Meta vê página parada); no TOQUE o Android abre
    // o /f/:slug no Chrome via intent:// (fallback: navegação normal).
    // pressel_config: { headline, previews: ["texto da 1ª conversa", ...] }
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS pressel_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS pressel_config JSONB`,

    // ─────────────────────────────────────────────────────────────
    // STATUS VIP GLOBAL (jul/2026) — produto ÚNICO oculto que destrava os
    // stories VIP de TODAS as modelos (fallback quando o chat não tem
    // story_vip_product_id próprio). Igual ao is_chat_plan: fora do catálogo,
    // configurado de forma simples (link + código) na tela de Chats.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS is_story_plan BOOLEAN NOT NULL DEFAULT false`,

    // ─────────────────────────────────────────────────────────────
    // FUNIL: conversas visíveis ANTES do e-mail (jul/2026)
    // visible_chat_ids: array JSONB de chat_ids. Quando preenchido, o lead
    // ANÔNIMO que entrou por este funil vê SÓ essas conversas na lista.
    // Depois do e-mail, a lista volta ao normal (todas as visíveis/reveladas).
    // NULL/vazio = sem restrição.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS visible_chat_ids JSONB`,

    // ─────────────────────────────────────────────────────────────
    // ASSINATURAS COM VALIDADE (jul/2026) — vale pro sistema inteiro.
    // product_offers.duration_days: validade do acesso desta oferta (mensal 33,
    //   trimestral 95; NULL = vitalício). Cada cobrança do webhook RENOVA
    //   (expires_at = NOW() + duração). Vencido sem renovar = acesso trava.
    // user_access.expires_at: quando o acesso expira (NULL = nunca).
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE product_offers ADD COLUMN IF NOT EXISTS duration_days INTEGER`,
    `ALTER TABLE user_access ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`,
    `CREATE INDEX IF NOT EXISTS idx_user_access_expires ON user_access(expires_at) WHERE expires_at IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // GRUPOS (jul/2026) — grupos-bot estilo WhatsApp com timeline POR LEAD.
    // groups: o grupo em si. is_free = canal (nunca digita, sem trial, conteúdo
    //   aberto, CTA fixo). Pago: trial de trial_seconds acumulados com o grupo
    //   aberto; depois blur + popup dos planos (produto vinculado) + Passe.
    // products.is_group_pass: o produto "Passe Vitalício" — libera TODOS os
    //   grupos, atuais e futuros (fica no catálogo se quiser).
    // group_personas: elenco (só nome + gênero; sem foto).
    // group_scenes: mini-conversas importáveis por JSON. category classifica
    //   (papo/pesado/apresentacao/midia/cta/reacao/bomdia/boanoite), period
    //   restringe o horário, weight é o peso do sorteio. messages = JSONB
    //   [{p:1..n (slot de persona), g:'f'|'m' (gênero do slot, opcional),
    //     t:'text'|'image'|'presentation'|'media_video'|'cta', text, gap_s}].
    // group_sessions: 1 por (grupo, lead) — trial acumulado + agenda de cenas.
    // group_messages: histórico por sessão; retention_hours apaga os antigos.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS is_group_pass BOOLEAN NOT NULL DEFAULT false`,
    `CREATE TABLE IF NOT EXISTS groups (
        id              SERIAL PRIMARY KEY,
        name            VARCHAR(120) NOT NULL,
        avatar_url      TEXT,
        description     TEXT,
        is_free         BOOLEAN NOT NULL DEFAULT false,
        pinned          BOOLEAN NOT NULL DEFAULT false,
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        telegram_url    TEXT,
        cta_label       VARCHAR(120),
        cta_link        TEXT,
        media_video_library_id    VARCHAR(20),
        media_video_collection_id VARCHAR(60),
        media_image_urls          JSONB,
        presentation_male_urls    JSONB,
        presentation_female_urls  JSONB,
        msgs_per_hour   INTEGER NOT NULL DEFAULT 60,
        retention_hours INTEGER NOT NULL DEFAULT 24,
        trial_seconds   INTEGER NOT NULL DEFAULT 60,
        members_count   INTEGER NOT NULL DEFAULT 248,
        online_count    INTEGER NOT NULL DEFAULT 25,
        invite_chat_ids JSONB,
        invite_delay_seconds INTEGER NOT NULL DEFAULT 120,
        display_order   INTEGER NOT NULL DEFAULT 0,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS group_personas (
        id              SERIAL PRIMARY KEY,
        group_id        INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        name            VARCHAR(60) NOT NULL,
        gender          VARCHAR(1) NOT NULL DEFAULT 'f',
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_personas_group ON group_personas(group_id) WHERE active = true`,
    `CREATE TABLE IF NOT EXISTS group_scenes (
        id              SERIAL PRIMARY KEY,
        group_id        INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        category        VARCHAR(20) NOT NULL DEFAULT 'papo',
        period          VARCHAR(12) NOT NULL DEFAULT 'any',
        weight          INTEGER NOT NULL DEFAULT 1,
        messages        JSONB NOT NULL,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_scenes_group ON group_scenes(group_id, category) WHERE active = true`,
    `CREATE TABLE IF NOT EXISTS group_sessions (
        id              SERIAL PRIMARY KEY,
        group_id        INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        customer_email  VARCHAR(255),
        visitor_id      VARCHAR(64),
        trial_used_seconds INTEGER NOT NULL DEFAULT 0,
        trial_started_at   TIMESTAMPTZ,
        last_seen_at    TIMESTAMPTZ,
        next_scene_at   TIMESTAMPTZ,
        invited_at      TIMESTAMPTZ,
        state           JSONB NOT NULL DEFAULT '{}',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_sessions_email ON group_sessions(group_id, LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_group_sessions_visitor ON group_sessions(group_id, visitor_id)`,
    `CREATE TABLE IF NOT EXISTS group_messages (
        id              SERIAL PRIMARY KEY,
        session_id      INTEGER NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
        persona_id      INTEGER REFERENCES group_personas(id) ON DELETE SET NULL,
        sender          VARCHAR(10) NOT NULL DEFAULT 'bot',
        type            VARCHAR(20) NOT NULL DEFAULT 'text',
        content         TEXT,
        media_url       TEXT,
        meta            JSONB,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_messages_session ON group_messages(session_id, id)`,
    `CREATE INDEX IF NOT EXISTS idx_group_messages_created ON group_messages(created_at)`,

    // Funil: entrada direto num grupo ou na aba de grupos
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS entry_group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL`,

    // ─────────────────────────────────────────────────────────────
    // GRUPOS v2 (jul/2026): fotos por PASTA da Bunny Storage (em vez de
    // link por link) + proporção de gênero nas apresentações.
    //   *_folder: caminho da pasta na storage zone (ex: "grupos/casadas/fotos")
    //   female_ratio: % das cenas de APRESENTAÇÃO que devem ser de MULHER
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS media_image_folder VARCHAR(200)`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS presentation_male_folder VARCHAR(200)`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS presentation_female_folder VARCHAR(200)`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS female_ratio INTEGER NOT NULL DEFAULT 80`,

    // ─────────────────────────────────────────────────────────────
    // PÓS-VENDA (jul/2026) — correções e estrutura nova
    // ─────────────────────────────────────────────────────────────

    // Push do funil: tentativas com backoff (erro temporário não é mais
    // 'failed' permanente — o worker re-agenda até 5x).
    `ALTER TABLE funnel_scheduled_pushes ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`,

    // Idempotência de venda NO BANCO: o mesmo (gateway, sale_id, produto) só
    // pode existir 1x — mata a race de webhooks concorrentes que o SELECT-
    // antes-de-INSERT não segurava. Antes do índice, limpa duplicatas
    // históricas exatas (mantém a linha mais antiga, que é a referenciada
    // por customer_call_history nos casos legados).
    `DELETE FROM user_access a
        USING user_access b
        WHERE a.gateway = b.gateway
          AND a.sale_id = b.sale_id
          AND a.product_id IS NOT DISTINCT FROM b.product_id
          AND a.sale_id IS NOT NULL
          AND a.id > b.id
          AND NOT EXISTS (SELECT 1 FROM customer_call_history h WHERE h.user_access_id = a.id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_access_sale_product
        ON user_access(gateway, sale_id, product_id)
        WHERE sale_id IS NOT NULL`,

    // PIX gerado: dedupe da mensagem "só falta pagar" (1 aviso por venda,
    // mesmo que o gateway reenvie o webhook de pendente várias vezes).
    // 15/12: pedidos que usam a página do Pix no domínio de pagamento (lib/pay-page.js)
    `CREATE TABLE IF NOT EXISTS pay_page_orders (
        pi VARCHAR(90) PRIMARY KEY, email VARCHAR(255), vid VARCHAR(80), origin VARCHAR(160), host VARCHAR(120),
        value NUMERIC(10,2), name VARCHAR(120), exp BIGINT, created_at TIMESTAMPTZ DEFAULT NOW(),
        shown_at TIMESTAMPTZ, capi_at TIMESTAMPTZ, browser_at TIMESTAMPTZ)`,
    `CREATE INDEX IF NOT EXISTS idx_pay_page_orders_at ON pay_page_orders (created_at DESC)`,
    // 14/12: cada evento mandado pro Facebook pelo servidor (Purchase/InitiateCheckout da Stripe)
    `CREATE TABLE IF NOT EXISTS capi_sends (
        id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT NOW(), event VARCHAR(40), event_id VARCHAR(120),
        email VARCHAR(255), campaign VARCHAR(60), bm VARCHAR(80), pixel VARCHAR(40), how VARCHAR(20),
        has_fbc BOOLEAN, has_fbp BOOLEAN, value NUMERIC(10,2), ok BOOLEAN)`,
    `CREATE INDEX IF NOT EXISTS idx_capi_sends_at ON capi_sends (at DESC)`,
    `CREATE TABLE IF NOT EXISTS pix_pending_notices (
        id              SERIAL PRIMARY KEY,
        gateway         VARCHAR(20) NOT NULL,
        sale_id         VARCHAR(100) NOT NULL,
        customer_email  VARCHAR(255),
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (gateway, sale_id)
    )`,
    // ...e também alimenta o POPUP do produto: com Pix pendente (<30min),
    // o paywall vira "termina de pagar seu Pix" com o código de copiar.
    `ALTER TABLE pix_pending_notices ADD COLUMN IF NOT EXISTS product_id INTEGER`,
    `ALTER TABLE pix_pending_notices ADD COLUMN IF NOT EXISTS pix_code TEXT`,
    `ALTER TABLE pix_pending_notices ADD COLUMN IF NOT EXISTS amount NUMERIC(10,2)`,
    `CREATE INDEX IF NOT EXISTS idx_pix_pending_email
        ON pix_pending_notices(LOWER(customer_email), product_id, created_at DESC)`,

    // ─────────────────────────────────────────────────────────────
    // GRUPOS v3 (jul/2026): elenco AUTOMÁTICO de nomes + pastas por categoria
    //   sender_name/gender: nome gravado na própria mensagem (fim das
    //   personas manuais na geração; persona_id vira legado)
    //   media_folders: { "academia": "pasta/na/bunny", "banho": "..." } —
    //   cenas referenciam por chave ({"t":"image","folder":"academia"})
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS sender_name VARCHAR(80)`,
    `ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS sender_gender VARCHAR(1)`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS media_folders JSONB DEFAULT '{}'::jsonb`,

    // ─────────────────────────────────────────────────────────────
    // RELATÓRIO DE NOTIFICAÇÕES (jul/2026): cada disparo/lote vira uma linha
    // com o funil completo: alvos → aceitos (Google/Apple) → exibidos no
    // aparelho (beacon do SW ao mostrar) → abertos (beacon no clique).
    // Fontes agregadas por DIA via (source, ref_id, day); manual/broadcast
    // têm ref_id NULL = linha nova por disparo.
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS push_log (
        id          SERIAL PRIMARY KEY,
        source      VARCHAR(20) NOT NULL,
        ref_id      INTEGER,
        day         DATE NOT NULL DEFAULT CURRENT_DATE,
        title       VARCHAR(160),
        targets     INTEGER NOT NULL DEFAULT 0,
        accepted    INTEGER NOT NULL DEFAULT 0,
        delivered   INTEGER NOT NULL DEFAULT 0,
        opened      INTEGER NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_push_log_bucket
        ON push_log(source, ref_id, day) WHERE ref_id IS NOT NULL`,
    // origem do push agendado da SEQUÊNCIA de boas-vindas (step_id é FK de
    // funnel_steps, não serve pros passos de instalação)
    `ALTER TABLE funnel_scheduled_pushes ADD COLUMN IF NOT EXISTS install_step_id INTEGER`,

    // ROTINA DIÁRIA de notificações pós-instalação: slots de horário
    // (Brasília) com mensagem e público; o push-worker dispara 1x/dia cada
    // slot ativo (last_sent_date trava re-envio no mesmo dia).
    `CREATE TABLE IF NOT EXISTS engagement_push_slots (
        id              SERIAL PRIMARY KEY,
        send_time       TIME NOT NULL,
        title           VARCHAR(120) NOT NULL,
        body            VARCHAR(300),
        url             VARCHAR(300) DEFAULT '/',
        icon_url        VARCHAR(500),
        audience        VARCHAR(20) NOT NULL DEFAULT 'all',
        active          BOOLEAN NOT NULL DEFAULT true,
        last_sent_date  DATE,
        created_at      TIMESTAMPTZ DEFAULT NOW()
    )`,

    // ─────────────────────────────────────────────────────────────
    // CENTRAL DE SUPORTE + SEQUÊNCIA PÓS-INSTALAÇÃO (jul/2026)
    // ─────────────────────────────────────────────────────────────

    // Chat de Suporte nasce criado (se nenhum existir): o dono só edita
    // nome/foto no editor normal de chats. reply_mode 'all' = todo mundo
    // pode escrever; input sempre visível (é suporte, não roteiro).
    `INSERT INTO chats (name, status_label, access, reply_mode, input_mode, is_support, listed, active, tag)
        SELECT 'Suporte', 'online', 'free', 'all', 'always', true, true, true, 'oficial'
        WHERE NOT EXISTS (SELECT 1 FROM chats WHERE is_support = true)`,

    // Sequência de boas-vindas APÓS INSTALAR o app: passos com atraso
    // relativo (minutos após a 1ª subscription do e-mail). Agendados na
    // fila funnel_scheduled_pushes — compra aprovada cancela o restante.
    `CREATE TABLE IF NOT EXISTS install_push_steps (
        id              SERIAL PRIMARY KEY,
        delay_minutes   INTEGER NOT NULL,
        title           VARCHAR(120) NOT NULL,
        body            VARCHAR(300),
        url             VARCHAR(300) DEFAULT '/',
        icon_url        VARCHAR(500),
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Trava de 1 sequência por e-mail (instalou uma vez, sequência uma vez)
    `CREATE TABLE IF NOT EXISTS install_sequence_sent (
        email       VARCHAR(255) PRIMARY KEY,
        created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Ícone/foto no push agendado (sequência usa; etapas de funil podem usar)
    `ALTER TABLE funnel_scheduled_pushes ADD COLUMN IF NOT EXISTS icon_url VARCHAR(500)`,

    // Seed da sequência padrão (+5min / +1h / +3h) — só se estiver vazia
    `INSERT INTO install_push_steps (delay_minutes, title, body, url)
        SELECT * FROM (VALUES
            (5,   'Elas já sabem que você chegou 😏', 'Tem gente online querendo falar com você agora. Entra aí…', '/'),
            (60,  'Você tem mensagens esperando 👀',  'Não deixa ela no vácuo… ela ainda tá online.', '/'),
            (180, 'Última chamada de hoje 🔥',        'O movimento tá rolando AGORA dentro do app. Vem ver o que você tá perdendo.', '/')
        ) AS seed(delay_minutes, title, body, url)
        WHERE NOT EXISTS (SELECT 1 FROM install_push_steps)`,

    // Seed da rotina diária padrão (1 manhã + 2 noite) — só se estiver vazia
    `INSERT INTO engagement_push_slots (send_time, title, body, url, audience)
        SELECT * FROM (VALUES
            ('09:30'::time, 'Bom dia 😏 já acordaram pensando em você', 'Tem novidade fresquinha te esperando no app. Dá uma passadinha…', '/', 'all'),
            ('20:00'::time, '🔥 A noite começou por lá',               'É agora que elas ficam online. Entra e aproveita o movimento.', '/', 'all'),
            ('22:30'::time, 'Ainda acordado? 👀',                      'Melhor horário do app: conversas e conteúdo novo rolando AGORA. Só falta você.', '/', 'all')
        ) AS seed(send_time, title, body, url, audience)
        WHERE NOT EXISTS (SELECT 1 FROM engagement_push_slots)`,

    // ─────────────────────────────────────────────────────────────
    // GRUPOS v4 (jul/2026) — LINHA DO TEMPO COMPARTILHADA ("canal vivo").
    // A timeline deixa de ser materializada por lead: vira uma AGENDA
    // recorrente (dia do ciclo × horário Brasília) COMPUTADA na hora da
    // leitura — todo mundo vê o mesmo, nada é gravado no banco, zero worker.
    //   groups.cycle_days     ciclo da agenda em dias (7 → 45); repete ao fim
    //   groups.window_hours   janela rolante visível (padrão 72h)
    //   groups.cycle_anchor   "dia 0 00:00" (meia-noite Brasília) do ciclo
    //   groups.trial_end_chat_id  chat de convite disparado quando o TRIAL
    //                             esgota (server-side, no heartbeat)
    //   group_schedule_items  itens da agenda: dia (0-based) + minuto do dia
    //                         + bloco de mensagens (mesmo formato das cenas;
    //                         t: text|image|video|audio|presentation|vonce|cta)
    //   group_broadcasts      envio manual NA HORA (painel): entra na
    //                         timeline de todos; group_ids NULL = todos os
    //                         grupos (1 linha, sem fan-out)
    // media_folders vira v2: { chave: {path, label, hidden} } — hidden tira
    // a pasta da galeria (pastas de rosto/apresentação só pro roteiro).
    // Camada POR LEAD continua em group_sessions/group_messages, agora SÓ
    // pra: mensagens do próprio lead, cenas 'reacao' e roteiro 'entrada'.
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS cycle_days INTEGER NOT NULL DEFAULT 7`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS window_hours INTEGER NOT NULL DEFAULT 72`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS cycle_anchor TIMESTAMPTZ`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS trial_end_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL`,
    // âncora dos grupos existentes = meia-noite (Brasília) do dia de criação
    `UPDATE groups SET cycle_anchor =
        date_trunc('day', created_at AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
        WHERE cycle_anchor IS NULL`,
    `CREATE TABLE IF NOT EXISTS group_schedule_items (
        id              SERIAL PRIMARY KEY,
        group_id        INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        day             INTEGER NOT NULL DEFAULT 0,
        time_minutes    INTEGER NOT NULL DEFAULT 540,
        messages        JSONB NOT NULL,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_schedule_group
        ON group_schedule_items(group_id, day, time_minutes) WHERE active = true`,
    `CREATE TABLE IF NOT EXISTS group_broadcasts (
        id              SERIAL PRIMARY KEY,
        group_ids       JSONB,
        sender_name     VARCHAR(80),
        type            VARCHAR(20) NOT NULL DEFAULT 'text',
        content         TEXT,
        media_url       TEXT,
        meta            JSONB,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_group_broadcasts_created ON group_broadcasts(created_at)`,
    // {cidade} nas apresentações da agenda: geo por IP (mesmo padrão do chat)
    `ALTER TABLE group_sessions ADD COLUMN IF NOT EXISTS ip VARCHAR(64)`,
    `ALTER TABLE group_sessions ADD COLUMN IF NOT EXISTS city VARCHAR(120)`,

    // Cross-sell com DESCONTO: 2º link de checkout do produto (promocional).
    // Usado nos CTAs de recomendados do chat de Suporte — link normal vem
    // de product_offers/product_plans como sempre.
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_checkout_url TEXT`,

    // ── PREMIUM (jul/2026): o plano "leva tudo" do chat ──────────────────────
    // product_offers.is_premium: marca o CÓDIGO de oferta do plano Premium.
    // Venda aprovada desse código libera AUTOMATICAMENTE, além do chat:
    // status (produto is_story_plan), vídeos (explore_config) e o grupo VIP
    // (groups.pinned) por PREMIUM_GROUP_DAYS dias — ver lib/sales-processor.js.
    `ALTER TABLE product_offers ADD COLUMN IF NOT EXISTS is_premium BOOLEAN NOT NULL DEFAULT false`,
    // product_plans.is_premium: marca o PLANO visual Premium — o app destaca em
    // DOURADO e os paywalls de vídeos/status oferecem ele como "leve tudo".
    `ALTER TABLE product_plans ADD COLUMN IF NOT EXISTS is_premium BOOLEAN NOT NULL DEFAULT false`,

    // ── PREMIUM: AUTOCONFIGURAÇÃO (jul/2026) ─────────────────────────────────
    // O dono colou o código da oferta Premium na config dos vídeos (desbloqueio
    // por código). Se esse código pertence ao produto do CHAT, ele é o Premium:
    // marca sozinho — sem depender de ninguém achar o campo certo no painel.
    `UPDATE product_offers po SET is_premium = true
     FROM products p
     WHERE p.id = po.product_id AND p.is_chat_plan = true AND po.is_premium = false
       AND po.offer_id IN (
         SELECT trim(x) FROM gamification_config gc,
             unnest(string_to_array(COALESCE(gc.value->>'unlock_offer_codes', ''), ',')) AS x
         WHERE gc.key = 'explore_config'
       )`,
    // O plano visual chamado "PREMIUM" do produto do chat também é marcado
    // sozinho (dá o card dourado com os benefícios escritos pelo dono).
    `UPDATE product_plans pp SET is_premium = true
     FROM products p
     WHERE p.id = pp.product_id AND p.is_chat_plan = true AND pp.active = true
       AND pp.is_premium = false AND UPPER(pp.name) LIKE '%PREMIUM%'`,

    // ── PREMIUM v2: a FONTE DA VERDADE é o card "Assinatura do Chat" ─────────
    // (topo da tela Modelos e Chats). O card grava a oferta com offer_name =
    // nome do plano (VIP/PREMIUM) — o slot PREMIUM é o Premium, o VIP não é.
    // Salvar o card mantém isso; estas linhas corrigem o estado JÁ salvo.
    `UPDATE product_offers po SET is_premium = true
     FROM products p
     WHERE p.id = po.product_id AND p.is_chat_plan = true
       AND po.is_premium = false AND po.offer_name ILIKE '%premium%'`,
    `UPDATE product_offers po SET is_premium = false
     FROM products p
     WHERE p.id = po.product_id AND p.is_chat_plan = true
       AND po.is_premium = true AND po.offer_name IS NOT NULL AND po.offer_name NOT ILIKE '%premium%'
       AND EXISTS (SELECT 1 FROM product_offers po2 WHERE po2.product_id = p.id AND po2.offer_name ILIKE '%premium%')`,

    // ── Contador de vídeos assistidos POR PESSOA (e-mail/visitante) ──────────
    // Antes era só localStorage: trocar de celular zerava o grátis. Agora o
    // servidor guarda o que cada identidade já viu (leve: 1 linha por vídeo).
    `CREATE TABLE IF NOT EXISTS explore_seen (
        identity   VARCHAR(180) NOT NULL,
        video_id   VARCHAR(90)  NOT NULL,
        seen_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (identity, video_id)
    )`,

    // ── LIVES: tempo grátis assistido por pessoa POR DIA (faixa liberada) ────
    // 1 linha por (pessoa, dia). Zera naturalmente virando o dia (day_key novo).
    `CREATE TABLE IF NOT EXISTS lives_watch (
        identity   VARCHAR(180) NOT NULL,
        day_key    INTEGER      NOT NULL,
        seconds    INTEGER      NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (identity, day_key)
    )`,

    // ── ROTINA DE PUSH: dias da semana por slot ──────────────────────────────
    // weekdays = array de inteiros 0..6 (0=domingo). NULL/vazio = todos os dias
    // (comportamento antigo mantido).
    `ALTER TABLE engagement_push_slots ADD COLUMN IF NOT EXISTS weekdays INTEGER[]`,

    // ── CHAT: sumir pra quem já é VIP/Premium ────────────────────────────────
    // Ex.: conversa que oferece o VIP some da lista depois que o cliente compra
    // (mesmo que já tenha falado com ela). Default false = comportamento antigo.
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS hide_when_member BOOLEAN NOT NULL DEFAULT false`,

    // ── PRODUTO: ativo mas fora do catálogo ──────────────────────────────────
    // Produto funciona (compra, acesso, vínculo a chat/popup/9,90) mas NÃO
    // aparece na vitrine. Default false = aparece normal.
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS catalog_hidden BOOLEAN NOT NULL DEFAULT false`,

    // ── CHAT: isca VIP "só prévia" ───────────────────────────────────────────
    // A modelo manda a 1ª mensagem, o lead não-VIP vê a PRÉVIA legível na lista,
    // mas ao tocar NÃO abre a conversa — abre o popup de virar VIP. Incentivo:
    // "tem gente te chamando e você não consegue nem abrir". Default false.
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS teaser_locked BOOLEAN NOT NULL DEFAULT false`,

    // ── CHAT: entra no RODÍZIO de online ─────────────────────────────────────
    // false (padrão) = SEMPRE online (comportamento atual; funil/tráfego ficam
    // aqui). true = entra na esteira: fica online só em janelas do dia, mostra
    // "visto há X" fora delas e não responde enquanto offline.
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS in_rotation BOOLEAN NOT NULL DEFAULT false`,

    // ── VENDA: origem (UTM) — qual chat/funil trouxe a venda ─────────────────
    // Vem do utm_content do link de checkout (ex.: 'chat_7'), devolvido pela
    // Kirvano no webhook. Alimenta o relatório "vendas por chat".
    `ALTER TABLE user_access ADD COLUMN IF NOT EXISTS utm_content VARCHAR(120)`,
    `CREATE INDEX IF NOT EXISTS idx_user_access_utm ON user_access (utm_content) WHERE utm_content IS NOT NULL`,

    // ── CARRINHO ABANDONADO: lead identificado abriu o checkout e não pagou ──
    // O clique registra a intenção; o chat-worker checa depois e o SUPORTE
    // manda a mensagem ("a {modelo} tá te esperando") + upsell de plano.
    `CREATE TABLE IF NOT EXISTS checkout_intents (
        id BIGSERIAL PRIMARY KEY,
        customer_email VARCHAR(255) NOT NULL,
        chat_id INTEGER,
        checkout_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        abandon_sent_at TIMESTAMPTZ,
        upsell_sent_at TIMESTAMPTZ,
        completed BOOLEAN NOT NULL DEFAULT false
    )`,
    `CREATE INDEX IF NOT EXISTS idx_checkout_intents_open ON checkout_intents (created_at) WHERE completed = false`,

    // ── SAUDAÇÃO AUTOMÁTICA (chats VIP) ──────────────────────────────────────
    // Cliente pago abre uma conversa VAZIA (sem roteiro rodado) e manda a 1ª
    // mensagem → a modelo responde UMA frase aleatória da lista global (parece
    // viva; depois a IA assume). Liga/desliga POR CHAT (checkbox no painel).
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS greeting_enabled BOOLEAN NOT NULL DEFAULT false`,
    // saudação AGENDADA: a frase fica guardada aqui e sai 30-90s depois (real:
    // ninguém responde na hora) — o worker/poll entregam quando vence
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS pending_greeting TEXT`,
    // Lista GLOBAL de frases (gamification_config, editável no painel de Chats).
    // period: any | manha | tarde | noite | madrugada (hora de Brasília).
    // {nome} = nome do cliente (fallback "amor"); {cidade} = cidade da sessão —
    // frases com {cidade} só entram no sorteio quando a sessão TEM cidade.
    `INSERT INTO gamification_config (key, value, description) VALUES
        ('chat_greetings', '{
            "enabled_default": false,
            "phrases": [
                { "text": "oi", "period": "any" },
                { "text": "oii", "period": "any" },
                { "text": "oiii", "period": "any" },
                { "text": "olá", "period": "any" },
                { "text": "oi, tudo bem?", "period": "any" },
                { "text": "oi amor", "period": "any" },
                { "text": "oii lindo", "period": "any" },
                { "text": "oi gato", "period": "any" },
                { "text": "oii amor, tudo bom?", "period": "any" },
                { "text": "oi, de onde vc é?", "period": "any" },
                { "text": "oii, chegou agora?", "period": "any" },
                { "text": "oi sumido kkk", "period": "any" },
                { "text": "oii, tava esperando vc me chamar", "period": "any" },
                { "text": "oi, que bom que me chamou", "period": "any" },
                { "text": "oii, me conta de onde vc fala", "period": "any" },
                { "text": "oi lindo, tudo bem com vc?", "period": "any" },
                { "text": "oii, demorou pra falar comigo em kkk", "period": "any" },
                { "text": "oi {nome}", "period": "any" },
                { "text": "oii {nome}, tudo bem?", "period": "any" },
                { "text": "oi, vc é novo por aqui?", "period": "any" },
                { "text": "oii, vi que vc é de {cidade}, adoro aí", "period": "any" },
                { "text": "vc é de {cidade} né? conheço gente aí kkk", "period": "any" },
                { "text": "bom dia", "period": "manha" },
                { "text": "bom diaa, acordou cedo em", "period": "manha" },
                { "text": "oii, bom dia amor", "period": "manha" },
                { "text": "boa tarde", "period": "tarde" },
                { "text": "oii, boa tarde. tava aqui à toa kkk", "period": "tarde" },
                { "text": "boa noite", "period": "noite" },
                { "text": "oii, boa noite lindo", "period": "noite" },
                { "text": "oii, acordado a essa hora?", "period": "madrugada" },
                { "text": "vc também não dorme kkk", "period": "madrugada" },
                { "text": "oi, insônia também? kkk", "period": "madrugada" }
            ]
        }'::jsonb, 'Frases da saudação automática dos chats (1ª resposta em conversa vazia)')
        ON CONFLICT (key) DO NOTHING`,

    // ═══════════════════════════════════════════════════════════════════════
    // ROLETA VIP — giro grátis pro cliente identificado (catálogo)
    // ═══════════════════════════════════════════════════════════════════════
    // Estado por e-mail: saldo de giros, se já fez o 1º giro (que é sempre
    // CHAMADA, programado), controle do popup 1x/dia e código de convite.
    `CREATE TABLE IF NOT EXISTS roulette_state (
        email           VARCHAR(255) PRIMARY KEY,
        spins           INTEGER NOT NULL DEFAULT 0,
        first_spin_done BOOLEAN NOT NULL DEFAULT false,
        last_popup_date DATE,
        ref_code        TEXT UNIQUE,
        credited_today  INTEGER NOT NULL DEFAULT 0,
        credit_date     DATE,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_roulette_state_ref ON roulette_state(ref_code)`,

    // Prêmios sorteados. 'call' nasce pendente (espera o cliente escolher a
    // modelo); 'content' e 'spin' já nascem entregues (claimed = true).
    `CREATE TABLE IF NOT EXISTS roulette_prizes (
        id          BIGSERIAL PRIMARY KEY,
        email       VARCHAR(255) NOT NULL,
        kind        VARCHAR(20) NOT NULL,
        product_id  INTEGER REFERENCES products(id) ON DELETE SET NULL,
        claimed     BOOLEAN NOT NULL DEFAULT false,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_roulette_prizes_email ON roulette_prizes(LOWER(email), created_at DESC)`,

    // Visitas por link de convite — 1 visitante conta 1 vez pra cada código.
    `CREATE TABLE IF NOT EXISTS roulette_ref_visits (
        ref_code    TEXT NOT NULL,
        visitor_id  VARCHAR(80) NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (ref_code, visitor_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_roulette_ref_visits_code ON roulette_ref_visits(ref_code)`,

    // Config da roleta (desligada por padrão — o dono liga no painel).
    `INSERT INTO gamification_config (key, value, description)
        VALUES ('roulette', '{
            "enabled": false,
            "popup_delay_sec": 5,
            "call_product_ids": [],
            "content_product_id": null
        }'::jsonb, 'Roleta VIP: liga/desliga, atraso do popup e prêmios reais')
        ON CONFLICT (key) DO NOTHING`,

    // Lembrete "seus giros acabaram" (tela de COMPARTILHAR): controla a janela
    // do popup quando o cliente está SEM giro. NULL = nunca mostrou ainda.
    `ALTER TABLE roulette_state ADD COLUMN IF NOT EXISTS last_share_popup_date DATE`,

    // Visita de convite que virou GIRO de verdade (o teto de 3/dia barra as
    // demais). O painel conta credited=true — antes contava toda visita e o
    // número "giros por convite" saía inflado.
    `ALTER TABLE roulette_ref_visits ADD COLUMN IF NOT EXISTS credited BOOLEAN NOT NULL DEFAULT false`,

    // ═══════════════════════════════════════════════════════════════════════
    // CONSUMO DA CHAMADINHA "DIRETA" (jul/2026)
    // ═══════════════════════════════════════════════════════════════════════
    // Problema: a chamada de vídeo cadastrada com link direto (products.
    // direct_call_video_url) não tinha COMO ser marcada como usada — a tabela
    // customer_call_history exige FK pra video_calls.id e o produto-direct usa
    // um id virtual em texto ('direct-N'). Resultado: o cliente reabria a
    // mesma chamada infinitas vezes (inclusive a premiada pela Roleta VIP).
    //
    // Aqui o histórico é por PRODUTO (não por video_call), com o MESMO conceito
    // de "slot" do histórico legado: e-mail + produto + o acesso que deu direito
    // (compra/prêmio) OU o brinde. Acesso novo (recompra ou prêmio novo da
    // roleta) = slot novo = a chamada volta a ficar disponível.
    `CREATE TABLE IF NOT EXISTS product_call_history (
        id              BIGSERIAL PRIMARY KEY,
        customer_email  TEXT NOT NULL,
        product_id      INTEGER NOT NULL,
        user_access_id  INTEGER,
        gift_id         INTEGER,
        seen_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_product_call_history_slot
        ON product_call_history (LOWER(customer_email), product_id,
                                 COALESCE(user_access_id, 0), COALESCE(gift_id, 0))`,
    `CREATE INDEX IF NOT EXISTS idx_product_call_history_email
        ON product_call_history (LOWER(customer_email))`,

    // ═══════════════════════════════════════════════════════════════════════
    // PIXEL DO FACEBOOK (Fase 1, jul/2026) — atribuição do clique do anúncio.
    // Guarda fbclid/_fbp/_fbc + UTMs por visitante, e amarra ao e-mail quando
    // ele se identifica. É o elo entre o anúncio e os eventos que mandamos pro
    // Meta via API de Conversões (e a Purchase da Fase 2).
    // ═══════════════════════════════════════════════════════════════════════
    `CREATE TABLE IF NOT EXISTS ad_attributions (
        id           BIGSERIAL PRIMARY KEY,
        visitor_id   VARCHAR(80),
        email        VARCHAR(255),
        fbclid       TEXT,
        fbc          TEXT,
        fbp          TEXT,
        utm_source   TEXT,
        utm_medium   TEXT,
        utm_campaign TEXT,
        utm_content  TEXT,
        utm_term     TEXT,
        funnel_slug  TEXT,
        ip           VARCHAR(64),
        user_agent   TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_attr_visitor
        ON ad_attributions (visitor_id) WHERE visitor_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_ad_attr_email
        ON ad_attributions (LOWER(email)) WHERE email IS NOT NULL`,

    // ═══════════════════════════════════════════════════════════════════════
    // TEMPO NO APP (ago/2026) — o heartbeat de 60s soma +1 min/pessoa/dia.
    // Alimenta o "tempo médio no app" e "retornantes" do Dashboard novo.
    // Mesmo padrão do lives_watch (leve, 1 UPSERT por minuto de app aberto).
    // ═══════════════════════════════════════════════════════════════════════
    `CREATE TABLE IF NOT EXISTS usage_minutes (
        identity  TEXT NOT NULL,
        day_key   DATE NOT NULL,
        minutes   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (identity, day_key)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_usage_minutes_day ON usage_minutes (day_key)`,

    // ═══════════════════════════════════════════════════════════════════════
    // QUIZ DE ENTRADA (ago/2026) — pressel elaborada em formato de quiz.
    // /q/:slug → 3+ perguntas visuais → resultado com {cidade} → CTA cai no
    // link de funil existente. config JSONB guarda perguntas/opções/resultados
    // (montados no painel). Destino especial 'free_call' credita 1 chamada
    // grátis (estilo roleta: lead escolhe 1 de até 3 modelos).
    // ═══════════════════════════════════════════════════════════════════════
    `CREATE TABLE IF NOT EXISTS quizzes (
        id          SERIAL PRIMARY KEY,
        slug        VARCHAR(80) UNIQUE NOT NULL,
        name        VARCHAR(120) NOT NULL,
        active      BOOLEAN NOT NULL DEFAULT true,
        config      JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    // ── Painel: roleta com conversão (set/2026) ─────────────────────────────
    // Visita pelo link de convite ganha o e-mail quando o visitante se cadastra
    // (amarrado no /login/promote pelo visitor_id) → dá pra saber quem veio do
    // convite e COMPROU. Compartilhamentos passam a ser contados no servidor.
    `ALTER TABLE roulette_ref_visits ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255)`,
    `CREATE INDEX IF NOT EXISTS idx_roulette_ref_visits_visitor ON roulette_ref_visits (visitor_id)`,
    `ALTER TABLE roulette_state ADD COLUMN IF NOT EXISTS share_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE roulette_state ADD COLUMN IF NOT EXISTS first_share_at TIMESTAMPTZ`,
    // Roleta turbinada: amigos que entraram e ainda NÃO viraram giro (regra
    // 'N amigos = 1 giro, teto por dia' — o que passa do teto fica guardado).
    `ALTER TABLE roulette_state ADD COLUMN IF NOT EXISTS ref_pending INTEGER NOT NULL DEFAULT 0`,

    // ── Desconto ao desistir (out/2026): 1 desconto por pessoa NA VIDA ────
    `CREATE TABLE IF NOT EXISTS exit_discounts (
        id          BIGSERIAL PRIMARY KEY,
        identity    VARCHAR(255) NOT NULL UNIQUE,
        email       VARCHAR(255),
        visitor_id  VARCHAR(80),
        kind        VARCHAR(10) NOT NULL,
        ref         INTEGER,
        plan        VARCHAR(20),
        shown_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        clicked_at  TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_exit_discounts_email ON exit_discounts (LOWER(email))`,

    // ── ENCONTROS (estilo Tinder) — out/2026 ───────────────────────────────
    // Perfil = chat marcado no painel (foto = avatar do chat) + idade + etiqueta
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS enc_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS enc_age INTEGER`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS enc_tag VARCHAR(80)`,
    `ALTER TABLE chats ADD COLUMN IF NOT EXISTS enc_order INTEGER NOT NULL DEFAULT 0`,
    // Perfil do LEAD (nome/apelido, idade, faixa que quer ver, foto)
    `CREATE TABLE IF NOT EXISTS encounter_profiles (
        identity    VARCHAR(255) PRIMARY KEY,
        email       VARCHAR(255),
        visitor_id  VARCHAR(80),
        name        VARCHAR(60),
        age         INTEGER,
        age_min     INTEGER DEFAULT 18,
        age_max     INTEGER DEFAULT 45,
        photo_url   TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    // Limite de curtidas + trava
    `CREATE TABLE IF NOT EXISTS encounter_state (
        identity    VARCHAR(255) PRIMARY KEY,
        likes_used  INTEGER NOT NULL DEFAULT 0,
        lock_until  TIMESTAMPTZ,
        lock_count  INTEGER NOT NULL DEFAULT 0,
        started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    // Cada curtida/passada (1 por lead × chat; "passou" volta no dia seguinte)
    `CREATE TABLE IF NOT EXISTS encounter_swipes (
        id          BIGSERIAL PRIMARY KEY,
        identity    VARCHAR(255) NOT NULL,
        chat_id     INTEGER NOT NULL,
        action      VARCHAR(8) NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (identity, chat_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_enc_swipes_identity ON encounter_swipes (identity)`,
    // Curtidas DE VOLTA (a modelo curtiu o lead), agendadas; is_match = abre conversa
    `CREATE TABLE IF NOT EXISTS encounter_likes (
        id            BIGSERIAL PRIMARY KEY,
        identity      VARCHAR(255) NOT NULL,
        email         VARCHAR(255),
        chat_id       INTEGER NOT NULL,
        due_at        TIMESTAMPTZ NOT NULL,
        is_match      BOOLEAN NOT NULL DEFAULT false,
        delivered_at  TIMESTAMPTZ,
        seen_at       TIMESTAMPTZ,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (identity, chat_id)
    )`,
    `ALTER TABLE encounter_likes ADD COLUMN IF NOT EXISTS free_msgs_left INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_enc_likes_due ON encounter_likes (due_at) WHERE delivered_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_enc_likes_identity ON encounter_likes (identity)`,
    // Métrica: eventos do Encontros ficam em tracking_events (enc_*); venda
    // sai carimbada utm_content = 'enc_<origem>' (msg|match|lock|likes|profile)
    // Boas-vindas no estilo novo (foto + nome da modelo): troca SÓ os textos
    // padrão de fábrica — se o dono editou no painel, fica como ele deixou.
    `UPDATE install_push_steps SET title = '{nome}', body = 'Oi, vi que você chegou… tá aí?'
        WHERE title = 'Elas já sabem que você chegou 😏'`,
    `UPDATE install_push_steps SET title = '{nome}', body = 'Te mandei uma coisa e você nem viu…'
        WHERE title = 'Você tem mensagens esperando 👀'`,
    `UPDATE install_push_steps SET title = '{nome} postou no status', body = 'Fotos novas, só pra quem tá no app. Some daqui a pouco'
        WHERE title = 'Última chamada de hoje 🔥'`,
    // Alarme de lentidão (lib/ops-monitor.js): histórico dos avisos
    `CREATE TABLE IF NOT EXISTS ops_alerts (
        id          SERIAL PRIMARY KEY,
        kind        VARCHAR(20) NOT NULL,
        title       VARCHAR(120),
        body        TEXT,
        stats       JSONB,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    // Raio-x de cada minuto do app (lib/ops-monitor.js): o Argos lê pra mostrar o que
    // aconteceu em cada alarme. Guarda 14 dias (o próprio monitor apaga o resto).
    `CREATE TABLE IF NOT EXISTS ops_minutes (
        at           TIMESTAMPTZ PRIMARY KEY DEFAULT NOW(),
        reqs         INTEGER NOT NULL DEFAULT 0,
        p90          INTEGER NOT NULL DEFAULT 0,
        chats_avg    INTEGER NOT NULL DEFAULT 0,
        errors       INTEGER NOT NULL DEFAULT 0,
        pool_waiting INTEGER NOT NULL DEFAULT 0,
        loop_lag     INTEGER NOT NULL DEFAULT 0,
        load1        REAL NOT NULL DEFAULT 0,
        pushes       INTEGER NOT NULL DEFAULT 0,
        top          JSONB,
        admin        JSONB,
        db_running   JSONB
    )`,
    // A conexão só leitura do Argos precisa ler o raio-x: quem lê ops_alerts passa a ler estas também
    `DO $$ DECLARE r RECORD; BEGIN
        FOR r IN SELECT DISTINCT grantee FROM information_schema.role_table_grants
                  WHERE table_name = 'ops_alerts' AND privilege_type = 'SELECT' AND grantee <> CURRENT_USER LOOP
            EXECUTE format('GRANT SELECT ON ops_minutes, engagement_push_slots TO %I', r.grantee);
        END LOOP;
    END $$`,
    // Raio-x: consumo do próprio app x máquina inteira + conexões do banco no pior momento da fila
    `ALTER TABLE ops_minutes ADD COLUMN IF NOT EXISTS app_cpu SMALLINT`,
    `ALTER TABLE ops_minutes ADD COLUMN IF NOT EXISTS host_cpu SMALLINT`,
    `ALTER TABLE ops_minutes ADD COLUMN IF NOT EXISTS pool_total SMALLINT`,
    `ALTER TABLE ops_minutes ADD COLUMN IF NOT EXISTS pool_idle SMALLINT`,
    `ALTER TABLE ops_minutes ADD COLUMN IF NOT EXISTS extra JSONB`,
    // Foto do processador (lib/ops-profile.js): quais funções gastaram CPU num engasgo. 14 dias.
    `CREATE TABLE IF NOT EXISTS ops_profiles (
        id       BIGSERIAL PRIMARY KEY,
        at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reason   TEXT NOT NULL DEFAULT '',
        secs     SMALLINT NOT NULL DEFAULT 0,
        app_cpu  SMALLINT,
        summary  JSONB
    )`,
    `DO $$ DECLARE r RECORD; BEGIN
        FOR r IN SELECT DISTINCT grantee FROM information_schema.role_table_grants
                  WHERE table_name = 'ops_alerts' AND privilege_type = 'SELECT' AND grantee <> CURRENT_USER LOOP
            EXECUTE format('GRANT SELECT ON ops_profiles TO %I', r.grantee);
        END LOOP;
    END $$`,
    // Barra de notificação versão C: 1 giro de brinde por pessoa ao ativar
    `ALTER TABLE roulette_state ADD COLUMN IF NOT EXISTS push_bonus_at TIMESTAMPTZ`,
    // Lembrete do Pix (1x só, ~15 min depois de gerar, se não pagou)
    `ALTER TABLE pix_pending_notices ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ`,

    // SUPORTE "GABRIELA" (out/2026): boas-vindas 1x por e-mail (áudio+vídeo,
    // oferta do Premium c/ chamada bônus até offer_until) + mensagens que
    // somem sozinhas (Pix em 40 min) — ver routes/user-chats.js
    `CREATE TABLE IF NOT EXISTS support_welcome (
        email       VARCHAR(255) PRIMARY KEY,
        due_at      TIMESTAMPTZ NOT NULL,
        sent_at     TIMESTAMPTZ,
        with_offer  BOOLEAN,
        offer_until TIMESTAMPTZ,
        bonus_at    TIMESTAMPTZ,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_support_welcome_due ON support_welcome(due_at) WHERE sent_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS support_msg_expiry (
        message_id  INTEGER PRIMARY KEY,
        expires_at  TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_support_msg_expiry_at ON support_msg_expiry(expires_at)`,
    // Funil automático do CONVITE da roleta: quem abre o link de um amigo sem
    // conta entra no app como o lead do funil (sem login), direto na aba Grupos.
    `INSERT INTO funnels (slug, name, description, entry_type, active)
     VALUES ('convite-roleta', 'Convite da roleta (automático)', 'Usado pelo link de convite da roleta. Não apague.', 'group_list', true)
     ON CONFLICT (slug) DO NOTHING`,
    // Hora em que o worker PEGOU o push (resgate de órfão por deploy no meio)
    `ALTER TABLE funnel_scheduled_pushes ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`,
    // ─────────────────────────────────────────────────────────────
    // VENDAS JÁ PROCESSADAS (out/2026): a renovação sobrescreve o sale_id na
    // linha de acesso, então a venda ANTIGA "sumia" e um reenvio/reprocesso
    // dela contava como compra nova (dias grátis + mensagens repetidas +
    // totais inflados). Cada (gateway, venda, produto) entra aqui 1x só —
    // e a chave única também barra 2 cópias do mesmo webhook ao mesmo tempo.
    // TRAVA DE REEMBOLSO (nov/2026): cada reembolso/contestação de compra paga,
    // clientes bloqueados (e-mail + CPF) e compras recusadas de bloqueados.
    `CREATE TABLE IF NOT EXISTS refund_events (
        id          SERIAL PRIMARY KEY,
        gateway     VARCHAR(20) NOT NULL,
        sale_id     VARCHAR(120) NOT NULL,
        email       VARCHAR(255) NOT NULL,
        document    VARCHAR(20),
        kind        VARCHAR(20) NOT NULL,
        quick       BOOLEAN NOT NULL DEFAULT false,
        product_ids INTEGER[] NOT NULL DEFAULT '{}',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (gateway, sale_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_refund_events_email ON refund_events (email)`,
    `CREATE INDEX IF NOT EXISTS idx_refund_events_doc ON refund_events (document) WHERE document IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS blocked_customers (
        email        VARCHAR(255) PRIMARY KEY,
        document     VARCHAR(20),
        reason       TEXT,
        blocked_by   VARCHAR(60),
        blocked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        unblocked_at TIMESTAMPTZ,
        unblocked_by VARCHAR(60)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_blocked_doc ON blocked_customers (document) WHERE document IS NOT NULL AND unblocked_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS blocked_purchases (
        gateway    VARCHAR(20) NOT NULL,
        sale_id    VARCHAR(120) NOT NULL,
        email      VARCHAR(255) NOT NULL,
        amount     NUMERIC(10,2),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (gateway, sale_id)
    )`,
    `CREATE TABLE IF NOT EXISTS processed_sales (
        gateway     VARCHAR(20) NOT NULL,
        sale_id     VARCHAR(120) NOT NULL,
        product_id  INTEGER NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (gateway, sale_id, product_id)
    )`,
    // done=false enquanto a liberação está em andamento (reivindicada); vira
    // true quando terminou. Reivindicação velha sem terminar = processo caiu
    // no meio (deploy/OOM) → o reenvio do gateway pode liberar de novo.
    `ALTER TABLE processed_sales ADD COLUMN IF NOT EXISTS done BOOLEAN NOT NULL DEFAULT true`,
    // Carga inicial (1x só: só roda com a tabela vazia)
    `INSERT INTO processed_sales (gateway, sale_id, product_id)
        SELECT gateway, sid, pid FROM (
            SELECT gateway, sale_id AS sid, COALESCE(product_id, 0) AS pid FROM user_access
             WHERE sale_id IS NOT NULL AND gateway IS NOT NULL
            UNION
            SELECT gateway, LEFT(metadata->'last_sale'->>'sale_id', 120), COALESCE(product_id, 0) FROM user_access
             WHERE metadata->'last_sale'->>'sale_id' IS NOT NULL AND gateway IS NOT NULL
        ) x
        WHERE NOT EXISTS (SELECT 1 FROM processed_sales LIMIT 1)
        ON CONFLICT DO NOTHING`,
    // ─────────────────────────────────────────────────────────────
    // NOTIFICAÇÕES COM FOTO DA MODELO (out/2026, pedido do dono).
    // Banco de frases por período; o horário da rotina com bank_period
    // sorteia a frase do dia (gira em ciclo, sem repetir) e, POR APARELHO,
    // uma modelo (foto no lugar do ícone + {nome} no título). Toque abre o
    // chat dela (chat/midia) ou a aba Encontros (encontros, se ligada).
    `CREATE TABLE IF NOT EXISTS push_phrases (
        id          SERIAL PRIMARY KEY,
        period      VARCHAR(12) NOT NULL,
        kind        VARCHAR(12) NOT NULL DEFAULT 'chat',
        title       VARCHAR(100) NOT NULL,
        body        VARCHAR(200) NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `INSERT INTO push_phrases (period, kind, title, body, sort_order)
        SELECT * FROM (VALUES
            ('manha', 'chat', '{nome}', 'Bom dia lindo, vamos conversar?', 1),
            ('manha', 'chat', '{nome}', 'Acordei pensando em você… tá aí?', 2),
            ('manha', 'chat', '{nome}', 'Bom dia bb, dormiu bem?', 3),
            ('manha', 'chat', '{nome}', 'Ainda tô na cama com preguiça… vem me fazer companhia', 4),
            ('manha', 'chat', '{nome}', 'Oi, sumido. Bom dia pra você', 5),
            ('manha', 'chat', '{nome}', 'Te mandei uma coisa ontem e você nem viu…', 6),
            ('manha', 'chat', '{nome}', 'Saindo do banho agora, quer ver?', 7),
            ('manha', 'midia', '{nome} postou uma foto nova', 'Acabou de acordar e já mandou essa…', 8),
            ('manha', 'midia', '{nome} postou um vídeo', 'Vídeo de bom dia, só pra quem tá no app', 9),
            ('manha', 'midia', '{nome} postou no status', 'Foto do espelho logo cedo. Corre antes de sumir', 10),
            ('manha', 'encontros', '{nome} curtiu você', 'Ela viu seu perfil hoje cedo. Entra pra ver', 11),
            ('manha', 'encontros', '{nome} está a 2 km de você', 'Ela tá online agora. Entra pra ver', 12),
            ('manha', 'encontros', 'Você tem 3 curtidas novas', 'Tem gente perto de você esperando resposta', 13),
            ('manha', 'chat', '{nome}', 'Bom dia… hoje acordei carente', 14),
            ('tarde', 'chat', '{nome}', 'Oi bb, tá aí?', 15),
            ('tarde', 'chat', '{nome}', 'Tô entediada no trabalho… me distrai?', 16),
            ('tarde', 'chat', '{nome}', 'Acabei de sair da academia, toda suada', 17),
            ('tarde', 'chat', '{nome}', 'Você não me respondeu ainda…', 18),
            ('tarde', 'chat', '{nome}', 'Tô sozinha em casa hoje à tarde', 19),
            ('tarde', 'chat', '{nome}', 'Posso te mostrar uma coisa?', 20),
            ('tarde', 'midia', '{nome} postou um vídeo', 'Gravou na academia agora pouco', 21),
            ('tarde', 'midia', '{nome} postou 4 fotos novas', 'Fotos de biquíni na piscina. Só no app', 22),
            ('tarde', 'midia', '{nome} postou no status', 'Esse status só fica algumas horas', 23),
            ('tarde', 'encontros', '{nome} está a 1 km de você', 'Entra pra ver o perfil dela', 24),
            ('tarde', 'encontros', 'Deu match com {nome}', 'Ela também curtiu você. Manda um oi', 25),
            ('tarde', 'encontros', '{nome} curtiu você', 'Ela quer saber se você curte de volta', 26),
            ('tarde', 'chat', '{nome}', 'Almocei e bateu um tédio… conversa comigo', 27),
            ('tarde', 'chat', '{nome}', 'Tô te esperando faz tempo…', 28),
            ('noite', 'chat', '{nome}', 'Oi bb, tá aí?', 29),
            ('noite', 'chat', '{nome}', 'Acabei de chegar em casa… tô livre agora', 30),
            ('noite', 'chat', '{nome}', 'Saí do banho agora. Quer ver como eu tô?', 31),
            ('noite', 'chat', '{nome}', 'Hoje eu tô sozinha…', 32),
            ('noite', 'chat', '{nome}', 'Você vai me deixar no vácuo de novo?', 33),
            ('noite', 'chat', '{nome}', 'Tenho uma surpresa pra você', 34),
            ('noite', 'chat', '{nome}', 'Tô de camisola, deitada… pensando em você', 35),
            ('noite', 'chat', '{nome}', 'Me chama, tô online', 36),
            ('noite', 'midia', '{nome} postou um vídeo', 'Vídeo novo no quarto. Só pra quem tá no app', 37),
            ('noite', 'midia', '{nome} mandou uma foto', 'Toca pra ver antes que ela apague', 38),
            ('noite', 'midia', '{nome} postou no status', 'Ela tá se arrumando pra dormir…', 39),
            ('noite', 'midia', '{nome} entrou ao vivo', 'Ela tá online agora. Entra pra ver', 40),
            ('noite', 'midia', 'Conteúdo novo de {nome}', 'Fotos que ela nunca mostrou. Liberadas hoje', 41),
            ('noite', 'encontros', '{nome} está a 1 km de você', 'Ela tá online agora. Entra pra ver', 42),
            ('noite', 'encontros', 'Deu match com {nome}', 'Ela tá esperando sua mensagem', 43),
            ('noite', 'encontros', '{nome} curtiu você', 'E tá online neste momento', 44),
            ('noite', 'encontros', '5 mulheres perto de você', 'Estão online agora. Entra pra ver quem é', 45),
            ('noite', 'chat', '{nome}', 'Tô te devendo uma foto, lembra?', 46),
            ('noite', 'chat', '{nome}', 'Você não vai acreditar no que eu fiz hoje', 47),
            ('noite', 'chat', '{nome}', 'Liguei pra você… não atendeu', 48),
            ('madrugada', 'chat', '{nome}', 'Tá acordado?', 49),
            ('madrugada', 'chat', '{nome}', 'Não consigo dormir… conversa comigo?', 50),
            ('madrugada', 'chat', '{nome}', 'Deitada aqui sozinha…', 51),
            ('madrugada', 'chat', '{nome}', 'Ainda tá aí, bb?', 52),
            ('madrugada', 'chat', '{nome}', 'Tô com calor, não consigo dormir', 53),
            ('madrugada', 'chat', '{nome}', 'Se você tiver acordado, me chama', 54),
            ('madrugada', 'chat', '{nome}', 'Te mandei um áudio…', 55),
            ('madrugada', 'midia', '{nome} postou um vídeo', 'Gravou agora na cama. Só hoje', 56),
            ('madrugada', 'midia', '{nome} mandou uma foto', 'Foto de antes de dormir. Toca pra ver', 57),
            ('madrugada', 'midia', '{nome} postou no status', 'Some até amanhã de manhã', 58),
            ('madrugada', 'encontros', '{nome} está a 3 km de você', 'Também tá acordada. Entra pra ver', 59),
            ('madrugada', 'encontros', '{nome} curtiu você', 'Ela tá online agora, sem sono', 60),
            ('madrugada', 'encontros', 'Deu match com {nome}', 'Ela tá acordada te esperando', 61),
            ('madrugada', 'chat', '{nome}', 'Última vez que eu te chamo hoje…', 62),
            ('madrugada', 'chat', '{nome}', 'Boa noite? Ou ainda dá tempo?', 63),
            ('madrugada', 'chat', '{nome}', 'Tô aqui pensando besteira…', 64)
        ) AS seed(period, kind, title, body, sort_order)
        WHERE NOT EXISTS (SELECT 1 FROM push_phrases)`,
    `ALTER TABLE engagement_push_slots ADD COLUMN IF NOT EXISTS bank_period VARCHAR(12)`,
    // Troca a rotina antiga (3 textos fixos, ícone do app) pelos 4 horários
    // com foto — UMA vez só: só roda enquanto não existe horário de banco.
    `UPDATE engagement_push_slots SET active = false
        WHERE bank_period IS NULL
          AND NOT EXISTS (SELECT 1 FROM engagement_push_slots WHERE bank_period IS NOT NULL)`,
    `INSERT INTO engagement_push_slots (send_time, title, body, url, audience, active, bank_period)
        SELECT * FROM (VALUES
            ('09:30'::time, 'Frases da manhã', '(sorteada do banco)', '/', 'all', true, 'manha'),
            ('14:30'::time, 'Frases da tarde', '(sorteada do banco)', '/', 'all', true, 'tarde'),
            ('20:30'::time, 'Frases da noite', '(sorteada do banco)', '/', 'all', true, 'noite'),
            ('23:30'::time, 'Frases da madrugada', '(sorteada do banco)', '/', 'all', true, 'madrugada')
        ) AS seed(send_time, title, body, url, audience, active, bank_period)
        WHERE NOT EXISTS (SELECT 1 FROM engagement_push_slots WHERE bank_period IS NOT NULL)`,

    // RELATÓRIO DE NOTIFICAÇÕES v2 (28/10): QUEM abriu cada push (1 linha por
    // toque) — liga abertura → venda nas 24h seguintes. O e-mail vem da
    // inscrição do aparelho (o service worker manda o endpoint no beacon).
    `CREATE TABLE IF NOT EXISTS push_opens (
        id         BIGSERIAL PRIMARY KEY,
        pid        INTEGER NOT NULL,
        email      VARCHAR(255),
        opened_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_push_opens_at ON push_opens (opened_at)`,
    `CREATE INDEX IF NOT EXISTS idx_push_opens_email ON push_opens (LOWER(email))`,

    // TEMPO POR ABA (28/10): soma agregada por dia × aba (nada por lead —
    // 1 UPDATE por aba quando o app vai pro 2º plano).
    `CREATE TABLE IF NOT EXISTS tab_time_daily (
        day       DATE NOT NULL,
        tab       VARCHAR(20) NOT NULL,
        total_ms  BIGINT NOT NULL DEFAULT 0,
        visits    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, tab)
    )`,

    // GATILHOS DE CONVERSA (02/11): pós-chamada, Pix não pago com a própria
    // modelo, agradecimento do presente. 1 linha por ação; (email, kind, ref)
    // único = nunca dispara 2x a mesma coisa. val = nota da chamada (estrelas).
    `CREATE TABLE IF NOT EXISTS chat_trigger_jobs (
        id          BIGSERIAL PRIMARY KEY,
        email       VARCHAR(255) NOT NULL,
        kind        VARCHAR(20) NOT NULL,
        ref         VARCHAR(80) NOT NULL DEFAULT '',
        chat_id     INTEGER,
        val         INTEGER,
        run_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        done_at     TIMESTAMPTZ,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (email, kind, ref)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trigger_jobs_due ON chat_trigger_jobs (run_at) WHERE done_at IS NULL`,
    `ALTER TABLE pix_pending_notices ADD COLUMN IF NOT EXISTS model_notified_at TIMESTAMPTZ`,
    // PASSE DE RESPOSTAS (03/11): mensagem de gatilho (pós-chamada, Pix,
    // presente) libera N respostas do lead sem VIP; a modelo responde do banco
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS free_replies INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS trig_kind VARCHAR(20)`,
    `ALTER TABLE checkout_intents ADD COLUMN IF NOT EXISTS kind VARCHAR(10)`,
    // quem recebeu a mensagem de gatilho ANTES deste deploy (ex.: "gostou da
    // chamada?") e ainda não respondeu ganha o passe também (últimas 48h)
    `UPDATE chat_sessions cs SET free_replies = 2, trig_kind = COALESCE(m.meta->>'trig', 'pos')
       FROM chat_messages m
      WHERE m.session_id = cs.id AND cs.free_replies = 0
        AND m.meta->>'trig' IN ('pix', 'pos', 'gift')
        AND m.created_at > NOW() - INTERVAL '48 hours'
        AND m.id = (SELECT MAX(id) FROM chat_messages WHERE session_id = cs.id AND sender = 'bot')
        AND NOT EXISTS (SELECT 1 FROM chat_messages u WHERE u.session_id = cs.id AND u.sender = 'user' AND u.id > m.id)`,
    // 1º boot depois do deploy (02/11): liga os gatilhos com as conversas que
    // já foram montadas em produção (notificação, modelo de cada chamada,
    // chamada grátis) e ATIVA o "Grupinho de {cidade}" (id 14) — que nasceu
    // desligado pra ninguém ver "{cidade}" antes deste código entrar. Roda 1x
    // só: depois que a config existe, o INSERT não faz nada e o grupo não é
    // religado (o dono pode desligar à vontade).
    `WITH ins AS (
        INSERT INTO gamification_config (key, value, description)
        VALUES ('chat_triggers', '{"notif_chat_ids": [8, 10, 11, 13, 15, 17], "pix_model": {"enabled": true, "delay_min": 5}, "pos_call": {"enabled": true, "delay_min": 1, "map": {"15": 384, "17": 383, "19": 382, "20": 381, "21": 380, "22": 379, "23": 378, "24": 377, "25": 376, "26": 375, "42": 374, "43": 373, "44": 372, "45": 366, "46": 371, "47": 370, "48": 369, "49": 355}}, "free_call": {"enabled": true, "delay_min": 3, "chat_ids": [65], "offer_chat_ids": [378], "offer_delay_min": 30}, "rating": {"enabled": true}, "gifts": {"enabled": true, "exclude_chat_ids": [2, 24, 64, 7, 59, 73], "tiers": [{"key": "rosa", "name": "Rosa", "price": 9.9, "checkout_url": "https://pay.kirvano.com/0a9add68-eb64-4a21-ae00-73a15817cf38"}, {"key": "coracao", "name": "Coração", "price": 29.9, "checkout_url": "https://pay.kirvano.com/e7b67579-297f-4c57-a996-12dacfcb2006"}, {"key": "champanhe", "name": "Champanhe", "price": 59.9, "checkout_url": "https://pay.kirvano.com/060ed4b6-f16e-46c2-a667-060ef8fe34d8"}, {"key": "diamante", "name": "Diamante", "price": 119.9, "checkout_url": "https://pay.kirvano.com/42a72aaf-441e-4d7c-90ea-b2b6979a7cdc"}, {"key": "joias", "name": "Joias", "price": 249.9, "checkout_url": "https://pay.kirvano.com/ea2d1dee-26d4-4022-8185-daa870d2f5af"}, {"key": "conquista", "name": "Conquiste o coração dela", "price": 500, "checkout_url": "https://pay.kirvano.com/830a30f3-939e-4c56-b0c4-be0fa0515362", "special": true}]}}'::jsonb, 'Gatilhos de conversa (Pix, pós-chamada, presentes)')
        ON CONFLICT (key) DO NOTHING RETURNING 1
     )
     UPDATE groups SET active = true
      WHERE id = 14 AND name LIKE '%{cidade}%' AND EXISTS (SELECT 1 FROM ins)`,
    // dez/2026 — CHECKOUT NO APP (Pix da Stripe por categoria + caixinhas + teste A/B).
    // 1 linha por passo do lead: open (viu o popup), pre_yes/pre_no (oferta do
    // vitalício no modo B), pix (gerou), paid (pagou), card (foi pro cartão).
    `CREATE TABLE IF NOT EXISTS checkout_events (
        id         BIGSERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        vid        VARCHAR(80),
        email      VARCHAR(255),
        cat        VARCHAR(20) NOT NULL,
        variant    CHAR(1) NOT NULL,
        product_id INTEGER,
        step       VARCHAR(10) NOT NULL,
        amount     NUMERIC(10,2),
        bump       BOOLEAN NOT NULL DEFAULT false,
        vit        BOOLEAN NOT NULL DEFAULT false,
        pi         VARCHAR(80)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_checkout_events_date ON checkout_events (created_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_events_pi_step ON checkout_events (pi, step) WHERE pi IS NOT NULL`,
    // 20/12 — teste de caixinhas: qual caixinha (oferta@preço) o lead viu
    `ALTER TABLE checkout_events ADD COLUMN IF NOT EXISTS bump_key VARCHAR(24)`,
    // Teste A/B de conversa no funil (23/12): config por funil + quem caiu em cada lado
    `ALTER TABLE funnels ADD COLUMN IF NOT EXISTS ab_test JSONB`,
    `CREATE TABLE IF NOT EXISTS funnel_ab_visits (
        funnel_id   INTEGER NOT NULL,
        visitor_id  VARCHAR(80) NOT NULL,
        arm         CHAR(1) NOT NULL,
        chat_id     INTEGER,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (funnel_id, visitor_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_ab_visits_day ON funnel_ab_visits (funnel_id, created_at)`,
    // 24/12 — testes de crescimento (roleta × presente; convite de quem comprou): 1 linha por teste+e-mail+passo
    `CREATE TABLE IF NOT EXISTS growth_events (
        test        VARCHAR(24) NOT NULL,
        email       VARCHAR(255) NOT NULL,
        step        VARCHAR(12) NOT NULL,
        arm         CHAR(1) NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (test, email, step)
    )`,
    // 26/12 — oferta pós-compra: guarda o Pix (ref) e o valor (val) do passo
    `ALTER TABLE growth_events ADD COLUMN IF NOT EXISTS ref VARCHAR(90)`,
    `ALTER TABLE growth_events ADD COLUMN IF NOT EXISTS val NUMERIC(10,2)`,
    `ALTER TABLE growth_events ADD COLUMN IF NOT EXISTS variant VARCHAR(12)`,
    `CREATE INDEX IF NOT EXISTS idx_growth_events_day ON growth_events (test, step, created_at)`,
    // convite de quem comprou: tipo do convite na visita ('g' = grupo, 'c' = chamada; vazio = convite antigo da roleta)
    `ALTER TABLE roulette_ref_visits ADD COLUMN IF NOT EXISTS kind VARCHAR(4)`,
    // recepção do grupo em VARIAÇÕES (A/B/C): cada lead cai numa só; cena sem letra = A
    `ALTER TABLE group_scenes ADD COLUMN IF NOT EXISTS variant CHAR(1)`,
    `CREATE INDEX IF NOT EXISTS idx_group_sessions_entry_var ON group_sessions (group_id, created_at) WHERE state ? 'entry_var'`,
];

// Aplica schema.sql inteiro se o banco estiver vazio (primeiro deploy).
// Detecta vazio checando se a tabela `products` existe.
async function ensureBaseSchema() {
    try {
        const { rows } = await db.query(`
            SELECT EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'public' AND table_name = 'products'
            ) AS exists
        `);
        if (rows[0]?.exists) {
            logger.info('[schema] tabelas base já existem — pulando schema.sql');
            return;
        }
        logger.info('[schema] banco vazio detectado — aplicando schema.sql completo...');
        const fs = require('fs');
        const path = require('path');
        const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
        const schema = fs.readFileSync(schemaPath, 'utf8');
        await db.query(schema);
        logger.info('[schema] schema.sql aplicado com sucesso.');

        // Cria admin inicial
        const bcrypt = require('bcryptjs');
        const username = process.env.ADMIN_USERNAME || 'admin';
        const password = process.env.ADMIN_INITIAL_PASSWORD || 'admin12345';
        const { rows: existing } = await db.query('SELECT id FROM admins WHERE username = $1', [username]);
        if (existing.length === 0) {
            const hash = await bcrypt.hash(password, 12);
            await db.query('INSERT INTO admins (username, password_hash) VALUES ($1, $2)', [username, hash]);
            logger.info(`[schema] admin "${username}" criado. Senha: ${password === 'admin12345' ? 'admin12345 (TROQUE!)' : '(definida via env)'}`);
        }
    } catch (err) {
        logger.error('[schema] falha ao aplicar schema base:', err.message);
        throw err;
    }
}

async function runMigrations() {
    // Primeiro garante que o schema base existe
    try {
        await ensureBaseSchema();
    } catch (err) {
        // Relança: o server.js aborta o boot (process.exit) quando o schema base
        // falha. Antes este catch engolia o erro e o servidor subia SEM schema
        // (Postgres lento/indisponível no deploy = site no ar servindo 500).
        logger.error('[migrations] schema base falhou — abortando boot');
        throw err;
    }

    let applied = 0;
    let failed = 0;
    for (const sql of MIGRATIONS) {
        try {
            await db.query(sql);
            applied++;
        } catch (err) {
            failed++;
            logger.warn(`[migration] falhou: ${err.message} | SQL: ${sql.slice(0, 80)}...`);
        }
    }
    logger.info(`[migrations] ${applied}/${MIGRATIONS.length} aplicadas (${failed} falharam)`);
}

// ─────────────────────────────────────────────────────────────────────────
// Índices PESADOS do painel — criados em SEGUNDO PLANO, depois do listen.
// tracking_events/chat_messages têm milhões de linhas em produção: criar o
// índice no boot normal seguraria o deploy e travaria gravação na tabela.
// CONCURRENTLY = cria sem bloquear o app (lead continua gravando evento).
// Se uma criação for interrompida (deploy no meio), o Postgres deixa um
// índice INVÁLIDO com o mesmo nome — detectamos, derrubamos e refazemos.
// ─────────────────────────────────────────────────────────────────────────
const BACKGROUND_INDEXES = [
    { name: 'idx_tracking_type_date', sql: `ON tracking_events (event_type, created_at)` },
    { name: 'idx_chat_messages_user_date', sql: `ON chat_messages (created_at) WHERE sender = 'user'` },
    { name: 'idx_customers_created', sql: `ON customers (created_at)` },
    { name: 'idx_user_access_webhook_date', sql: `ON user_access (granted_at) WHERE granted_by = 'webhook'` },
    // out/2026 (auditoria): buscas por lead que varriam a tabela inteira
    { name: 'idx_chat_sess_lead_email', sql: `ON chat_sessions (LOWER(customer_email))` },
    { name: 'idx_chat_sess_lead_visitor', sql: `ON chat_sessions (visitor_id)` },
    { name: 'idx_group_sess_lead_email', sql: `ON group_sessions (LOWER(customer_email))` },
    { name: 'idx_group_sess_lead_visitor', sql: `ON group_sessions (visitor_id)` },
    // resgate de conversa travada (roda a cada 2s no worker)
    // métricas do funil (painel): filtra por funil + período
    { name: 'idx_funnel_visits_funnel_date', sql: `ON funnel_visits (funnel_id, visited_at)` },
    { name: 'idx_chat_sessions_resuming', sql: `ON chat_sessions (updated_at) WHERE awaiting = 'resuming'` },
    // gatilho Pix → modelo (a cada 15s) e lembrete do Pix (a cada 1 min)
    { name: 'idx_pix_notices_recent', sql: `ON pix_pending_notices (created_at) WHERE model_notified_at IS NULL` },
];

async function runBackgroundIndexes() {
    for (const idx of BACKGROUND_INDEXES) {
        try {
            const { rows } = await db.query(
                `SELECT i.indisvalid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
                 WHERE c.relname = $1`, [idx.name]);
            if (rows.length && rows[0].indisvalid) continue;
            if (rows.length) await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${idx.name}`);
            const start = Date.now();
            await db.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idx.name} ${idx.sql}`);
            logger.info(`[indices] ${idx.name} criado em ${Date.now() - start}ms`);
        } catch (err) {
            logger.warn(`[indices] ${idx.name} falhou: ${err.message}`);
        }
    }
}

module.exports = { runMigrations, runBackgroundIndexes };
