# Auditoria geral — 12/12/2026 (Fable)

Lista técnica (arquivo:linha) pra quem for corrigir. Explicação simples está na conversa com o dono.
Nada aqui foi alterado no código. "Conferido" = li a linha; "suspeita" = depende de tempo/dados.

## A. Checkout novo — corrigir ANTES do deploy

| # | Gravidade | Onde | Problema | Correção |
|---|---|---|---|---|
| A1 | CRÍTICO (conferido) | public/app.html:21866 e 22134 | Duas funções `base` no módulo MVCk; a 2ª (do botão do suporte) sobrescreve a do preço. `total()` chama `base()` → popup com caixinha (ou lado A com vitalício) mostra total errado e manda pra `pay.kirvano.com/undefined`. Linha 22107 (`base(p.u) === base(url)`) também quebra. | Renomear a 2ª pra `openBase` (exportar como `base`); na 22107 comparar a URL sem query com função própria. Retestar lado A com caixinha. |
| A2 | ALTO (conferido) | lib/sales-processor.js:290, 556 | Premium VITALÍCIO: `grantPremiumExtras` não recebe `lifetime` → Status/Vídeos vencem em 33 dias. | Passar `lifetime`; dias = null. |
| A3 | ALTO (conferido) | lib/app-checkout.js:329, 380 | Caixinha cuja oferta não é Kirvano/UUID de 36 caracteres some em `unpackItems`: cliente paga e não recebe, sem erro. | Só oferecer bump com `gateway='kirvano'` + UUID válido; `unpackItems` nunca descartar. Painel: listar só ofertas válidas. |
| A4 | ALTO (conferido) | lib/sales-processor.js:858 | Quem tem vitalício e compra o mensal do mesmo produto vira mensal (expires_at sobrescrito). Renovação antecipada perde os dias restantes. | `CASE WHEN expires_at IS NULL AND status='active' THEN NULL ELSE GREATEST(expires_at, NOW()) + intervalo END`. |
| A5 | ALTO (conferido) | sales-processor.js:168; push-worker.js:461; user-chats.js:3430; user.js:2263 | Pix antigo continua "pendente" quando o lead paga OUTRO Pix (trocou o pedido / "prefiro pagar só…"): modelo cobra, push de lembrete, popup "termine de pagar", vários botões de copiar no suporte. Lembrete aos 15 min aponta pra Pix da Stripe já vencido (900s). | Ao aprovar e ao gerar Pix novo: zerar pendentes do mesmo e-mail (2h). Lembrete do Pix Stripe aos ~8 min. |
| A6 | ALTO (conferido) | lib/gateways/stripe.js:68 | Reembolso Stripe de compra sem `offer_id` (grupo com desconto universal) não é processado: não tira acesso, não conta na trava, não vai pra Andrômeda. | Montar o reembolso direto de `user_access` (gateway+sale_id) e revogar por product_id. |
| A7 | MÉDIO (conferido) | routes/webhooks.js:316 | `logPaid` só roda no poll do app. Quem paga no banco e não volta fica fora do relatório A/B (pagos/faturamento subcontados). | Chamar `logPaid(sale_id)` no webhook quando `raw.src==='app_pix'`. |
| A8 | MÉDIO (conferido) | app.html:22107 (e 21674) | Reuso do Pix por 9 min ignora carimbo, plano e caixinhas: lead do desconto do grupo 5 vê o Pix do grupo 3; não dá pra trocar o pedido. | Exigir mesmo `ref`+escolhas; link "trocar pedido" na tela do Pix. |
| A9 | MÉDIO (conferido) | app.html:22003–22024, 22073 | `gen()` sem trava: 2 toques = 2 Pix; fechar no meio dá erro e deixa Pix pendente fantasma. | `S.busy` + conferir `S` depois do await. |
| A10 | MÉDIO (conferido) | app.html:22046–22059 | "Código copiado!" mesmo quando a cópia falhou (webview); código em 1 linha cortada, não dá pra copiar na mão. | Conferir resultado; se falhar, mostrar o código inteiro selecionável. |
| A11 | MÉDIO (conferido) | app.html:21849 | Fechar o popup para a conferência de pagamento; não há "Já paguei". | Conferência leve em 2º plano enquanto o Pix vive + botão "JÁ PAGUEI". |
| A12 | MÉDIO (conferido) | lib/stripe-pix.js:105 | Chave de idempotência não inclui utm/cat/var: mesmo pedido vindo de outro lugar em 5 min → erro 502; recompra (presente/chamada) em 5 min devolve o Pix já pago. | Incluir no hash; se o PI devolvido não estiver `requires_action`, gerar com chave nova. |
| A13 | MÉDIO (conferido) | user-stripe-pix.js:164; lib/rate-limit.js:53 | Poll de 4s chama a Stripe toda vez e conta no limite de 300/min por IP (CGNAT: ~20 leads no mesmo IP = bloqueio de login/compra). | Pôr a rota no `POLL_RE`; responder de `processed_sales`/memória; Stripe a cada ~12s. |
| A14 | MÉDIO (conferido) | lib/bunny.js:261; app-checkout.js:128 | Fotos do roteiro do grupo: com memória fria lista ~60 pastas em série; app desiste em 6s e manda pra Kirvano. | Dedupe em voo + servir a lista antiga enquanto atualiza; listar só as pastas do roteiro. |
| A15 | MÉDIO (estimado) | app.html CSS #mvCk | Em tela 360×640 o botão de pagar fica abaixo da dobra (VIP/Premium ~790px); marcar caixinha redesenha tudo e volta pro topo. | Botão fixo no rodapé do popup, topo menor em tela baixa, atualizar no lugar. |
| A16 | MÉDIO (conferido) | app.html:25543, 9565, 10048 | Roleta/desconto abrem ATRÁS do popup do Pix; botão voltar do Android ignora o popup. | Incluir `#mvCk,#mvPix` nos "ocupado"; voltar fecha o popup. |
| A17 | MÉDIO (conferido) | app.html:22078 | "Prefiro cartão" perde a escolha (escolheu Premium, abre o link clicado — VIP). | Servidor devolver o link do plano escolhido. |
| A18 | MÉDIO (suspeita) | sales-processor.js:364 | Poll e webhook ao mesmo tempo num Pix de vários itens: pós-venda roda 2x (total_purchases/gasto dobrados, 2 avisos, 2 envios à Andrômeda). | Trava por venda antes do loop. |
| A19 | BAIXO (conferido) | user-stripe-pix.js:129; stripe-pix.js | `receipt_email` + descrição com nome do produto adulto: vai no recibo da Stripe pro cliente e no painel da Stripe. | Descrição neutra; avaliar tirar o recibo. |
| A20 | BAIXO | user-stripe-pix.js:170; app.html popups | Poll responde "pago" mesmo se a liberação falhou (bloqueado/erro). Fotos sem plano B se o wsrv falhar. X de 32px, "Desconto reservado" sem desconto, "Não, só o mensal" em produto avulso. Reembolso parcial tira tudo; chamada comprada 2x não conta na trava. | Ver itens. |

## B. Painel — números errados com Stripe/caixinhas

- B1 (conferido) Líquido da Stripe = NULL: some de admin-sales-analytics.js (83, 99, 154, 292, 600 — `net_amount IS NOT NULL`) e aparece 0 em admin-dashboard.js:188/191, admin.js:239, admin-chats.js:1178. Correção: gravar o líquido real (andromeda-forward já busca) ou 98,81% na venda.
- B2 (conferido) Somas sem deduplicar por venda (cada item guarda o TOTAL): admin-sales-analytics.js:149, 288, 594; admin.js:239; admin-chats.js:1177; admin-funnels.js:339; admin-groups.js:183, 215. Pix de 2 itens (e bump Kirvano) conta dobrado. Correção: guardar o valor do item em metadata e usar nos relatórios por produto.
- B3 (conferido) Produto da caixinha nunca aparece no top produtos/pizza (DISTINCT ON sem ordem).
- B4 (conferido) sales-processor.js:848 — acesso que nasceu grátis (roleta/bônus/painel) e depois foi PAGO mantém `granted_by` antigo → venda fora dos relatórios; "vendas após abrir" usa created_at e perde renovações.
- B5 (conferido) sales-processor.js:594 — grupo comprado à parte por Premium pode voltar a 7 dias na renovação (metadata `premium_extra` não é limpa).
- B6 (conferido) user.js:2767, 3107 — conversão do funil carimbada na visita de outra pessoa (totais certos, detalhe errado).

## C. Servidor — o que trava quando o tráfego crescer (peso é CPU do app, não o banco)

1. ALTO user-groups.js:1031 — `GET /groups` remonta as 72h de TODOS os grupos a cada abertura do app só pra pegar a última mensagem. Guardar resumo por grupo 15–20s. `/open` mapeia tudo antes de cortar 400.
2. ALTO user-chats.js:2863 — `/chats/status` lê todos os espectadores de cada status (índice não casa). 2 índices + cache 20s.
3. MÉDIO-ALTO user-chats.js:906 — md5 dentro do sort (~6 mil hashes por lista). Calcular 1x por chat.
4. MÉDIO server.js:159/446/479 — app.html (1,36 MB) comprimido a cada acesso; `/f/:slug` é no-store (todo clique de anúncio baixa tudo). Buffers pré-comprimidos + ETag.
5. MÉDIO user-chats.js:1582 — poll do chat: 5–8 consultas a cada 2s.
6. MÉDIO user-chats.js:77, user-groups.js:46 — banco lento por +5s ⇒ `ownsProduct` devolve false ⇒ quem PAGOU vê paywall/grupo borrado. Devolver erro, não "bloqueado".
7. MÉDIO db/index.js:26 — pool principal sem `statement_timeout`.
8. MÉDIO — tabelas sem limpeza (sessões/mensagens anônimas, tracking_events, funnel_visits, webhook_logs, checkout_intents/events, chat_status_views…). Faxina noturna em lotes.
9. BAIXO user.js:1640 `/recent-sales` ordena user_access inteiro a cada home (cache 60s); `/app-config`, `/notifications/feed` sem cache; user-chats.js:933 rodízio sem cache; checkout_intents sem índice por e-mail.
10. Suspeita lib/chat-worker.js:216 — worker serial (30 sessões/tick, push aguardado): atraso de mensagens com muito lead em roteiro.

## D. App do cliente — fluidez em Android fraco

1. app.html:162 — Google Fonts bloqueia a 1ª pintura (tela branca em conexão ruim). Hospedar as fontes.
2. app.html:13590 — aba Conversas recarrega e redesenha a lista inteira a cada 15s (fileira de status volta pro começo).
3. app.html:13316, 12743, 12772 — grupo: 400 mensagens de uma vez, vídeos com preload, fotos em tamanho cheio, nunca apara.
4. Efeitos caros: `backdrop-filter` em tela cheia nos popups, animação por margin infinita, blur do rodapé (1440).
5. Boot: `/me` 2x, `typeLoop` do login rodando pra sempre, CSS/JS da gamificação desligada ainda no arquivo.
6. app.html:22117 — 6s de espera antes de cair pra Kirvano; `MV_ckOn` depende de 1 pedido no boot sem nova tentativa. Pré-carregar o checkout quando o paywall aparece.
7. app.html:10048 — voltar do Android dentro de conversa/grupo só vibra.

## E. Relatórios novos baratos (dados já existem)

Tempo Pix gerado→pago e taxa por produto/hora · aceitação da caixinha e do vitalício por preço · efeito do "prefiro pagar só…" (salva ou canibaliza) · links que ainda vão pra Kirvano · funil por categoria (abriu→oferta→Pix→pago→cartão) · recuperação por canal (suporte × push × modelo) · dinheiro órfão/bloqueado (webhook_logs não processados) · reembolso por produto/gateway/origem.
