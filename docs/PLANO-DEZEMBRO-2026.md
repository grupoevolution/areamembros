# Plano de dezembro/2026 — checklist (até o Natal)

Legenda: [EU] eu faço · [VOCÊ] depende do dono · [JUNTOS]

## A. Pendências que já existiam
- [VOCÊ] Confirmar se o deploy de 13/11 foi feito (trava de reembolso desligada + painel sem PerfectPay). Depois: ligar a trava e bloquear o cliente do golpe.
- [VOCÊ] Revisar os 5 chats de venda (386 Kauane, 387 Amanda, 388 Valéria, 390 Cida, 391 Priscila) e gravar os áudios ("🎙️ ÁUDIO:"). [EU] trocar texto por áudio.
- [VOCÊ] Conferir no checkout Kirvano: +R$0,99 no resumo e nome "Grupo VIP" em todos os grupos.
- [VOCÊ] Pixel 1955352221807772 aparece "indisponível" no app.
- [VOCÊ] Bella: VIP sem Premium vê o vídeo grátis ou a oferta de upgrade? (recomendo: vídeo).
- [EU] Vincular os vídeos da pasta "Chamadas" do Bunny aos chats (quando você montar).
- [EU] Percurso completo do lead + print real dos grupos nos chats da notificação (preciso usar seu Chrome).
- Guardados: quiz, Rebeca (389) para a rotina de 10 dias, IA no chat.

## B. Stripe (fechar e testar)
1. [VOCÊ] Link de pagamento R$9,90 (Pix + cartão, volta pra m.membrosvips.com/?go=compras) → me passa link + plink_.
2. [EU] Cadastrar no painel (Só pra Conversar, 10%) e criar o webhook. [VOCÊ] colar a chave whsec_.
3. [JUNTOS] 1 compra real de teste + pixel nas vendas da Stripe.
4. Fase 2: compra dentro do app (precisa da chave secreta no servidor).
⚠️ Stripe proíbe conteúdo adulto — risco de reter dinheiro; começar pequeno.

## B2. Status do app
- FEITO 03/12: X de fechar o status ficava ESCONDIDO atrás da barra "Ative as notificações" no app instalado
  (iPhone) → status por cima da barra, botão maior, respeita a área do relógio.

## C. Rodízio inteligente de chats (o que vende mais aparece mais)
- [EU] Painel com vendas por chat por dia (já existe o carimbo chat_X) → peso no rodízio da lista e na ordem do funil.
- [EU] Análise diária minha (junto com a análise do Argos) e ajuste do peso; o sistema só aplica.
- [EU] Fábrica de chats: modelo padrão a partir de docs/ANALISE-CHATS-VENDA.md; 2–3 chats novos por semana em teste A/B contra a Raquel.

## D. Rotina de 10 dias + esteira de produtos
- [VOCÊ] Responder as 4 perguntas (1 ou 2 modelos/dia; só quem tem notificação; dia 10 desconto ou grátis; 20% ou todos).
- [EU] Agendador por público + ~25 conversas (proposta em docs/ROTINA-10-DIAS.md).
- [JUNTOS] Mais produtos: chamadas novas (5–6/semana), conteúdos, tickets maiores (pacotes R$97–197, presentes).

## E. Ofertas paralelas para a base (renda extra)
- Casa de apostas — versão 1 (filtro "você aposta?", grupo esportivo no Telegram, link da casa, +18 e jogo responsável, casa .bet.br): [VOCÊ] print do grupo + link + confirmação .bet.br → [EU] crio a conversa escondida e a notificação. (Versões 2 e 3 = o dono faz; eu não monto nem disparo.)
- Curso do amigo (TikTok Shop/vídeos com IA, R$197–297, 60%): bom encaixe pra base, ticket alto. [EU] conversa de oferta + notificação, com promessa realista (sem "fique rico").
- Produtos físicos masculinos (máquina de cabelo, roupas): testar 1 produto afiliado por notificação.
- Regra: 1 oferta paralela por dia no máximo, fora dos horários da rotina, medir clique → venda; não competir com a venda principal nas primeiras 48h do lead.

## F. Broadcast de notificação → conversa (já existe)
- Hoje: Painel → Notificações → enviar com destino `/?chat=ID` → abre a conversa. Funciona.
- [EU] Melhorar ANTES de usar em massa: o envio manual sai pra TODOS de uma vez (~28 mil aparelhos) — foi isso que travou o app nos alarmes. Fazer o broadcast manual sair espalhado (como a rotina, em 30–60 min), agendar data/hora e excluir quem já respondeu "não".

## G. WhatsApp
- FEITO 03/12: suporte com vários números (1 por linha no painel, mesmo lead = mesmo número).
- [EU] SISTEMA DE WHATSAPP NOVO, do zero (pedido do dono 03/12), projeto separado na VPS:
  conectar N números por QR DENTRO dele (único lugar conectado); rodízio de Pix gerado entre os números
  (1º Pix num, próximo no outro; lead que já falou com um número fica nele); regra "não pagou em 7 min";
  compra aprovada; disparo pra clientes espaçado com SAIR; foto ver-uma-vez; botões (copiar Pix) se o motor
  aguentar; salvar contato dos leads (Google Contacts do aparelho) + status diário (cuidado: status derrubou
  números na Evolution — testar com 1 número primeiro). Integração com o app via webhook (Pix gerado/pago).
  1º passo: pesquisa de motores (Evolution v2, WAHA, Baileys direto, Uazapi, Z-API, W-API, Whapi) comparando
  ver-uma-vez, botões, status, estabilidade, custo.
- Detalhes 03/12 (dono): é pra CLIENTES (avisos, acesso, atualização, Pix, aprovada). LISTAS: subir CSV da
  Kirvano/PerfectPay → limpar números, juntar nome, tirar duplicados → lista de clientes. Envio: mensagem única
  OU FUNIL (1ª msg; só continua quando o lead RESPONDE). Tudo (Pix, aprovada, listas, funis) distribuído entre os
  números + o lead fica no número que falou com ele; espaçamento, limite por número/dia, SAIR. Status com banner
  + link (afiliado ML, bet) — pesquisar se o status aceita link clicável (texto com link funciona; botão não).
- Antigo:
- [EU] Distribuidor do link do suporte: 5+ números em fila (1→2→3…), o MESMO lead vai sempre pro MESMO número; número desligado no painel sai da fila. (Pequeno, vai com deploy.)
- Disparo em massa por API não oficial com rodízio de números pra escapar de bloqueio: eu não monto (é contornar a proteção anti-spam do WhatsApp; bloqueio em massa e risco de perder os números/base). Caminhos que monto: (1) API oficial por um provedor (BSP) com templates aprovados — dá pra tentar por outro BSP já que a BM direta falhou; (2) responder e nutrir quem CHAMA no WhatsApp (o lead puxou a conversa); (3) e-mail marketing pra base (barato, sem bloqueio, dá pra segmentar Pix gerado / comprou).

## H. Aguentar mais gente (meta: muitos mil simultâneos)
- [EU] Teste de carga no volume alvo + itens já mapeados: lista de conversas 1x ao abrir, endpoint leve da bolinha, pool do banco, raio-x do alarme. Ver CPU da VPS (dividida com sócio) e plano de subir máquina se precisar.

## I. Novas fontes de tráfego (você trata em outro chat)
- Pago fora da Meta + orgânico. Eu ajudo nas páginas/funis de entrada quando você definir as fontes.
