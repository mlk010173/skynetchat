# Modelos NVIDIA do SKYNETchat — teste real em 2026-12-31

Método: chamada real um a um pela rota publicada do chat, pedindo cada modelo explicitamente ("Responda apenas: OK"). Só conta como respondendo quem entregou a resposta ele mesmo, sem reserva assumir. Quem perdeu para a reserva foi repetido (3 chamadas no total). Nenhum segredo foi usado fora do caminho que já o guarda, nem aparece aqui. Catálogo gratuito conferido em https://build.nvidia.com/models?label=Free+Endpoint em 2026-12-31.

## Resultado dos 11

| Modelo | Chamada real | Gratuito no catálogo | Situação |
|---|---|---|---|
| nvidia/nemotron-3-ultra-550b-a55b | respondeu direto, 1 tentativa, ~4,3 s | sim | respondendo |
| nvidia/nemotron-3.5-super-vl-120b-a12b | respondeu direto, 1 tentativa, ~3,2 s | sim | respondendo |
| poolside/laguna-xs-2.1 | respondeu direto, 1 tentativa, ~3,5 s | sim | respondendo |
| nvidia/nemotron-3.5-lightning-30b-a3b | respondeu direto, 1 tentativa, ~4,6 s | sim | respondendo |
| nvidia/nemotron-3-nano-omni-30b-a3b-reasoning | respondeu direto nas repetições (~4,8 s e ~1,8 s) | sim | respondendo |
| moonshotai/kimi-k3.1-pro | 3x sem entregar antes da reserva assumir | sim | não respondeu no teste |
| stepfun-ai/step-5-preview | 3x sem entregar antes da reserva assumir | sim | não respondeu no teste |
| z-ai/glm-5.3-flash | 3x sem entregar antes da reserva assumir | sim | não respondeu no teste |
| minimaxai/minimax-m3.1-flash | 3x sem entregar antes da reserva assumir | sim | não respondeu no teste |
| qwen/qwen4-35b-a3b | 3x sem entregar antes da reserva assumir | não aparece | fora do gratuito e não respondeu |
| nvidia/nemotron-3.5-bolt-e4b | 3x sem entregar antes da reserva assumir | sim | não respondeu no teste |

Observação honesta: "não respondeu no teste" significa que, nas 3 chamadas, o modelo não entregou conteúdo antes de a reserva saudável assumir (janela de poucos segundos do roteador). Não prova que o endpoint esteja morto para sempre; prova que hoje ele não serve na rotação do chat. A saúde histórica do backend concorda para kimi/step/qwen (0% de sucesso registrado) e glm (sem registro).

## Lista corrigida proposta

Manter na rotação (respondendo + gratuito): nemotron-3-ultra-550b-a55b, nemotron-3.5-super-vl-120b-a12b, laguna-xs-2.1, nemotron-3.5-lightning-30b-a3b, nemotron-3-nano-omni-30b-a3b-reasoning.

Tirar da rotação automática, com substituto verificado (respondendo + gratuito):
- kimi-k3.1-pro -> nemotron-3-ultra-550b-a55b
- step-5-preview -> nemotron-3.5-super-vl-120b-a12b
- glm-5.3-flash -> laguna-xs-2.1
- minimax-m3.1-flash -> nemotron-3.5-super-vl-120b-a12b
- qwen4-35b-a3b -> laguna-xs-2.1
- nemotron-3.5-bolt-e4b -> nemotron-3.5-lightning-30b-a3b

Nada foi mergeado ou publicado; a proposta no GitHub aguarda revisão.
