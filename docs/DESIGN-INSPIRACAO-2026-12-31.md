# SKYNETchat — inspiração em chats de agente: substituições e melhorias

Data: 2026-12-31. Base: PR #25 (main 05724c3). Identidade preservada:
preto/grafite, vermelho tecnológico, laranja processando, verde concluído,
azul info, cinza idle. Nada simulado: animação só segue evento real.
Sem lib nova (bundle −23% do PR #25 não pode regredir): CSS/transição leve.

## Fontes (padrão, não clone de marca)
- Northbase, análise de 130 instâncias (ChatGPT, Claude, Gemini, Perplexity,
  Copilot, DeepSeek, Manus, v0, Retool): https://www.northbase.design/patterns/agentic-interface
  — chip de duração ("Thought for 26s"), resumo colapsável, linha da lista com
  spinner + passo ao vivo (Perplexity/Manus) como padrão mais forte de fundo.
- Setproduct, 16 padrões de agente (Cursor, Claude Code, Devin, Manus,
  ChatGPT Agent): https://www.setproduct.com/blog/ai-agent-ui-design-patterns
  — "live step ledger": pendente/rodando/concluído/falhou, colapsa em 1 linha.
- QuidProQuo, filosofia de componentes de chat agente:
  https://quidproquo.cc/posts/ai/2026-09-19-agent-chat-ui-component-design-en/
  — shimmer no composer durante streaming (ChatGPT), tool inline + painel
  lateral (Claude Artifacts), diff aceitável/rejeitável (Cursor).
- Codrops / Agentic UI: https://tympanus.net/codrops/discover/agentic-ui/
  — composer com enviar desabilitado sem texto, botão voltar-ao-fim sobre o
  campo, anel de contexto, toast com até 2 ações, banner persistente inline.
- v0 (telas reais): https://www.saasui.design/application/v0
  — chat ao lado de preview vivo, passos do agente ao lado do preview vazio.
- Promptline UI: https://promptline-ui.vercel.app/components
  — conversa que segue streaming e para ao rolar pra cima + voltar ao fim,
  ações com reveal-on-hover, loader pré-primeiro-token, caret de streaming.
- AI-native UI patterns: https://skillmd.com/skills/me-cedric/ai-native-ui-patterns
  — nunca spinner sem qualificação (fase + tempo), mostrar trabalho colapsado,
  4 níveis de superfície, mono = máquina, durações 100–150ms p/ cor/foco.
- Codex de interfaces conversacionais:
  https://github.com/eneryleen/ai-web-design-codex/blob/HEAD/03-site-types/conversational-and-ai-native-interfaces.md
  — auto-scroll só no fim (limiar ~60px), parar sempre visível, markdown parcial seguro.
- Streaming chat (Clinamen): https://clinamen.dev/preview/entries/text-streaming-chat/
  — reduced-motion: sem pacer/blur, fade ≤200ms sem deslocamento, thinking estático.

## O que o SKYNETchat já tem (não reinventar)
ActivityTimeline/StreamingStatus/ThinkingIndicator/ResponseStream com caret
vermelho (components/Streaming.jsx), feed+badges+toasts+skeleton acessível
(components/agent-activity/), "Trabalhou por Xs" (chip de duração), composer
com ativos/anexos/agente, parar visível, auto-scroll com pertoDoFim (140px),
tabular-nums em tempos, focus-visible vermelho, reduced-motion em vários blocos.

## Propostas priorizadas (substituição > enfeite)
### P0 — alto benefício, custo baixo
1. **Voltar-ao-fim flutuante** (Promptline/Codrops): hoje quem rola pra cima
   durante streaming perde o fio sem affordance de retorno. Botão circular
   grafite/vermelho sobre o composer, só quando lendoAntigo && busy; clique
   retoma follow. Toca Home.jsx → fila frontend (conflito com frentes ativas).
2. **Estado ao vivo na linha da conversa** (Perplexity/Manus via Northbase):
   sidebar mostra ponto laranja pulsante + passo atual real na conversa que
   está gerando, verde breve ao concluir. Sidebar tem frente própria ativa
   (skynet10-sidebar) → proposta, não implementação paralela.
3. **Shimmer de texto no estado** (ChatGPT/v0): substituir o rótulo estático
   da typing-bubble por brilho varrendo fg-3→fg. IMPLEMENTADO local (CSS puro).
4. **Toast com ação** (Codrops): erro de geração/cópia ganha "Tentar de novo"
   no próprio toast (máx. 1 ação), em vez de só fechar. Toca redutor de toasts
   + Home → fila.
### P1 — benefício médio
5. **Reveal-on-hover das ações da mensagem** só em pointer fino
   (@media hover:hover), mantendo sempre visível em toque/teclado
   (focus-within). Reduz ruído visual sem esconder de quem precisa.
6. **Escala tipográfica de metadados**: tempos/durações/ids em mono ou
   tabular-nums consistente (já parcial); rótulos de estado 10.5–11px com
   letter-spacing .02em — hierarquia sem aumentar elementos.
7. **Skeleton com forma do conteúdo** (imagem/pesquisa): linhas já existem;
   variante bloco 16:9 p/ mídia e linhas com favicon p/ fontes. Frente de
   pendências já trata skeleton de imagem → coordenar, não duplicar.
8. **Feedback tátil visual** (:active scale .97 em chips/ações):
   IMPLEMENTADO local junto do item 3, com reduced-motion desligando.
9. **Contraste de metadado**: fg-4 só p/ decorativo; tempo/estado legível
   mínimo fg-3 (AA em 11px sobre grafite) — auditar pares, não clarear tudo.
### P2 — avaliar depois
10. **Anel de contexto no composer** (Codrops/Promptline) — só se houver dado
    real de tokens da conversa; sem dado, seria vitrine. Não fazer sem backend.
11. **Preview lateral de artefato** (Claude/v0) — já há artefatos; evolução é
    painel redimensionável, custo alto, fora do ciclo atual.
12. **Diff aceitável/rejeitável** (Cursor) p/ edição de código gerado —
    depende de fluxo de aplicação real; proposta de produto, não de CSS.
13. **Iconografia**: manter Icons.jsx próprio (sem lib), grade 14/16px,
    traço consistente; estado nunca só por cor (ícone+rótulo, já praticado).

## Implementado localmente (branch design/inspiracao-substituicao)
- design-ui.css (bloco final isolado): shimmer na typing-bubble + :active
  leve em .chip/.bubble-actions, ambos com prefers-reduced-motion.
- design-inspiracao.test.js: contrato CSS (3 testes).
- Suíte oficial frontend: 448/448 (445 da base + 3 novos).
- NÃO regenerado site/ nem publicado: entra na fila única (frontend), que
  regenera o espelho uma vez ao publicar. Sem push.
