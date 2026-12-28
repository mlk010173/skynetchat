# Matriz de verificação SKYNETchat — 2026-12-28 (modo alto)

Classificação: funciona / quebrado / só vitrine / depende de secret, login ou deploy.
Evidências coletadas ao vivo em 2026-12-28 00:26–00:42 America/Sao_Paulo, sem segredos.

## Frontend (rotas)
Detalhe por rota em `docs/MATRIZ-FRONTEND-2026-12-28.md`. Resumo: site 200 (~0,6–0,75s);
nenhuma rota quebrada; `/dashboard`, `/account`, `/settings` dependem de login;
`/computador`, `/devtool`, `/integracoes` públicas mas backend exige login (agora avisam na tela).
Corrigido nesta rodada: Sandbox travava em "executando…" sem try/catch; catálogo de
568 conectores invisível (agora em `/integracoes`, rotulado só vitrine, lazy + paginação);
tela do Computador silenciosa em falha; Devtool com painel de saúde ao vivo e erros locais.

## Conectores/catálogo
- 568 conectores: **só vitrine** (`catalog_only`, contagem verificada).
- Reais: NVIDIA (modelos + imagem), Pollinations (fallback), Supabase, Render (agente/computer),
  Resend/Gmail configurados (booleanos no status), YouTube (busca em `midia` comprovada ao vivo).
- Só vitrine/frágil: SoundCloud busca, Vimeo busca, Spotify (scraping, cai para YouTube).
- Depende de secret: Hugging Face (`HF_TOKEN` ausente).

## Modelos NVIDIA (11 configurados, todos no catálogo público de 33)
- Funcionam: nemotron-3-ultra-550b (1655ms/97%), nemotron-3.5-super-vl-120b (485ms/99%),
  nemotron-3.5-lightning (381ms/99%), nemotron-3.5-bolt (430ms/96%), laguna-xs-2.1 (4177ms/99%, lento).
- Instáveis: minimax-m3.1-flash (50%), nemotron-3-nano-omni (55%).
- Quebrado/inativo: step-5-preview (0% sucesso). Sem histórico: kimi-k3.1-pro, glm-5.3-flash, qwen4-35b.
- Ordem de secrets preparada (não-secretos): bolt → lightning → super-vl → ultra → laguna →
  qwen4 → nano-omni → minimax → glm → kimi → step-5. Aplicar em `SKYNET_CATALOG`/`SKYNET_MODELS`
  quando houver token. Os outros 22 do catálogo são embeddings/guardas/detector — fora do chat.

## Imagem e vídeo
- `imagem` OPTIONS 204; POST vazio 400 rápido em produção. Geração NVIDIA depende de secret+quota.
- Aspecto no flux2 padrão: só vitrine (envia só prompt; doc aceita width/height/steps).
  `prompt-imagem.ts` completo mas não importado — caminho inativo.
- Vídeo: `/functions/v1/video` 404 (inexistente). Caminho real: NVIDIA Cosmos3 Nano
  (`ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano`, text2video → MP4) depende de acesso da
  conta + deploy; Pollinations vídeo é pago (secret futuro `POLLINATIONS_API_KEY` com saldo).

## Agente Render (11 ferramentas + computer 19 ações)
- `/health` 200 (0,43–0,62s), `/tools` 200 mas lista só 7; gate de token fail-closed (401 provado).
- Código real de navegador (Playwright/Chromium, screenshot, clique, abas), mas prova ao vivo
  depende de login/token — POSTs de sondagem não concluídos (aprovação expirada).
- Quebrados no código: ferramenta `imagem` lê `imagem_base64` removido; ação `estado` do computer
  não existe no worker; sessão morta não recria; `reiniciar` vaza sessão; computer aceita
  hosts privados/localhost; descrições vitrine (Google News, node/python/git no terminal).

## Edge Functions (29)
- OPTIONS ok (200/204): agent, agent-exec, api, auth, auth-code, automations-run, chat, computer,
  devtool, diag, email, imagem, integracoes, keepalive, lembretes, mcp, memorias, midia, models,
  print, sandbox, skills, status.
- Quebrado em produção: `automations-tick`, `conversations`, `crm`, `permissoes` fecham conexão no
  OPTIONS; `diag` sem token pendura (produção é versão anterior, deveria 401); `mock-llm` 404
  (não deployada); `modelos-provedor` 401 (verify_jwt ligado).
- Depende de deploy: correções de diag/agent/email/agent-exec/permissoes/computer (produção antiga,
  sem x-session em email/agent-exec). Depende de secret: `SKYNET_OPS_KEY`, `AGENT_TOKEN`
  (Supabase e Render iguais), `ADMIN_EMAILS`, `CODE_ENC_KEY`, `TICK_TOKEN`, `AUTH_CODE_PEPPER`.
- Status público: banco ok, 9/17 modelos saudáveis, chaves booleanas huggingface:false,
  resend/gmail/agente:true; uso 24h 2 chamadas/2 erros.

## Bloqueio desta rodada
As frentes mídia e agente foram bloqueadas por aviso de risco de execução ao processar os
worktrees e por aprovações de sondagem expiradas; correções delas estão mapeadas, não aplicadas.
Precisa do Pedro confirmar explicitamente processar/executar o código nesses worktrees.
Token Supabase segue de lado por decisão do Pedro — deploy das funções não foi tentado.
