# Mídia do SKYNET (imagem e vídeo) — 2026-12-28

## Imagem (`supabase/functions/imagem`)

- O prompt agora passa de verdade por `_shared/prompt-imagem.ts` (via
  `_shared/midia-geracao.ts#prepararPrompt`): contagens ("três olhos"), cores,
  fundo, estilo e proibições ("sem texto") viram reforços explícitos em inglês
  antes de ir para NVIDIA/Pollinations. Se o enriquecimento falhar, o prompt
  cru é usado (fallback seguro) — nunca deixa de gerar por causa disso.
  A resposta inclui `atributos` (chips PT-BR) e `aspecto`.
- **Aspecto real no flux2** (`black-forest-labs/flux.2-klein-4b`): o payload
  NVIDIA leva `width`/`height` do enum oficial da API reference
  (768·832·896·960·1024·1088·1152·1216·1280·1344) e `steps` com teto 4.
  Mapa: `1:1`→1024×1024, `16:9`→1344×768, `9:16`→768×1344,
  `4:3`→1280×960, `3:4`→960×1280. Antes ia só `{prompt}` e saía quadrado.
  Fonte: https://build.nvidia.com/black-forest-labs/flux_2-klein-4b/apireference
  (a página também diz "only width=1024 is supported" no texto do campo,
  apesar do enum — se a conta recusar dimensões não-quadradas com 422, a
  cadeia já cai para o Pollinations com o aspecto pedido).

## Vídeo (`supabase/functions/video`) — honesto sobre o acesso

Contrato público documentado do Cosmos3 Nano:
`POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano` com
`{model_mode:"text2video", prompt, resolution (enum 256/480/720 × aspecto),
num_frames, fps, num_inference_steps, negative_prompt?}` →
`{b64_video}` (MP4 em base64).
Fonte: https://build.nvidia.com/nvidia/cosmos3-nano/apireference

A função segue o padrão da imagem: validação antes da quota (POST vazio =
400), quota 2 vídeos/hora por IP (RPC `consume_image_quota` com chave
`video:<ip>`, contador separado), orçamento de 110s, prompt enriquecido e
`negative_prompt`. Defaults curtos: 480p no aspecto pedido, 49 frames, 24fps,
35 steps.

**O que pode faltar (não fingimos sucesso):** há relatos públicos de contas
com chave válida recebendo `404 page not found` nesse endpoint porque o
modelo não está provisionado para a conta
(https://forums.developer.nvidia.com/t/404-error-missing-api-endpoint-code-for-cosmos3-nano-on-build-nvidia-com/372044).
Nesse caso a função devolve **503 `endpoint_nao_provisionado`** explicando que
falta liberar o Cosmos3 Nano na conta NVIDIA — idem 401/403 →
503 `sem_acesso`, sem chave → 503 `sem_chave`, 200 sem `b64_video` → 502.
Frontend: botão "Criar vídeo" no menu + (Home), player `<video>` na bolha e o
erro do servidor mostrado como veio.

Para valer em produção falta, nesta ordem: (1) deploy da função `video`
(`supabase functions deploy video --no-verify-jwt`, com token — fora desta
frente), (2) confirmar que a conta NVIDIA tem o Cosmos3 Nano provisionado
(testar com a chave real; se der 404, pedir liberação/aguardar rollout).

## Sondagem sem token (2026-12-28, evidência)

| Alvo | Pedido | Resultado |
|---|---|---|
| `…/functions/v1/imagem` (produção atual) | `POST {}` sem token | **400** `{"ok":false,"error":"prompt obrigatorio"}` em 1,6s |
| `…/functions/v1/video` | `POST {}` sem token | **404** `Requested function was not found` — função ainda não deployada (esperado) |
| `ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano` | `POST {}` sem token | timeout de 30s sem resposta (sem chave não dá para concluir provisionamento) |
| `ai.api.nvidia.com/v1/genai/black-forest-labs/flux.2-klein-4b` | `POST {}` sem token | timeout de 30s sem resposta |
| `integrate.api.nvidia.com/v1/models` | `GET` sem chave | **200**, 33 modelos; os 11 da ordem nova (bolt→…→step-5, ver `docs/MODELOS.md`) estão todos na lista pública. Listar ≠ responder no chat: confirmar com `modelos-provedor?test=` antes de aplicar os secrets. Cosmos3/flux não aparecem nessa lista (são endpoints genai/cosmos, não chat). |

## Modelos de chat

Ordem nova e valores prontos (não-secretos) de `SKYNET_CATALOG`/`SKYNET_MODELS`:
ver a seção "Ordem nova de modelos (2026-12-28)" em `docs/MODELOS.md`.

## Honestidade de artefato e de erro (2026-12-31, frente backend)

- **200 não é sucesso até conferir o conteúdo** (`_shared/midia-geracao.ts`):
  imagem com `finishReason` de filtro/erro vira `conteudo_filtrado`/
  `falha_provedor`; base64 que não é JPEG/PNG/WebP de verdade (magic bytes)
  vira `resposta_sem_imagem`; `b64_video` só é vídeo se for MP4 (caixa
  `ftyp`). O `formato` devolvido sai dos bytes/content-type reais — antes
  era sempre `"jpeg"`, mesmo para PNG do Pollinations.
- **Sem troca silenciosa**: modelo/provedor de imagem desconhecido é 400 com
  a lista real (antes caía calado no flux2/`auto`); pedido explícito
  `provedor:"nvidia"` que falha devolve o erro classificado da NVIDIA em vez
  de trocar calado pelo Pollinations; no `auto`, o sucesso do fallback diz
  `fallback_de:"nvidia"` + `nvidia_erro:{codigo,mensagem}`.
- **Erros classificados** com o mesmo vocabulário imagem/vídeo:
  `sem_acesso`/`endpoint_nao_provisionado` (503), `pedido_recusado` (422,
  inclui HTTP 400), `limite_provedor` (429, inclui 402; vídeo repassa
  `retry_after`), `timeout_provedor` (504).
- **`/status` mede o vídeo**: sonda de prompt vazio no Cosmos3 (não gera nem
  cobra) entra como `gerador-video-nvidia` com `status`/`codigo` — 404 =
  `endpoint_nao_provisionado`, o estado conhecido da conta hoje, visível no
  painel em vez de omitido. As demais sondas também passaram a devolver
  `status`/`codigo` (o painel já lia `item.status`, mas recebia só ok/ms).
