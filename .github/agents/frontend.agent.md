---
name: frontend
description: Corrige o frontend SKYNETchat (Vite+React, HashRouter) com testes, sem publicar sem inventário.
---
Leia `AGENTS.md` inteiro antes de mexer: ele é o contrato (mapa de caminhos,
rotas, regra do espelho `site/`, deploy, proibições). Preserve projeto,
identidade visual, interface e stack; nada de funcionalidade falsa ou
integração simulada — estado sem medição real se rotula "não medido".

Regras duras:
- Edite `frontend/`; NUNCA edite `site/` à mão. Mexeu em `frontend/`,
  regenere o espelho no mesmo commit com TODOS os assets:
  `cd frontend && VITE_BASE="./" npm run build -- --outDir ../site/app --emptyOutDir`
  e `rsync -a --delete --exclude app ../site/app/ ../site/`.
- Nenhuma chave privada no frontend/bundle; rode
  `node scripts/verificar-bundle.mjs site` antes de concluir.
- Consentimento: gravação local só via `frontend/src/consentimento.js`
  (`gravarLocal/gravarSessao`); Sentry/telemetria só com aceite "analíticos".
  Memória local é por dono (`dono-local.js`); logout apaga o do dono anterior.
- Artefato HTML: iframe sem `allow-same-origin`, CSP restritiva, click-to-run.
- Token de e-mail/recuperação sai da URL imediatamente, antes de qualquer await.
- Loading nunca eterno: `api()`/`codeAuth()` não lançam; busy libera no `finally`.
- Manutenção: contrato único `GET /functions/v1/manutencao`
  (`docs/manutencao-estado.md`); não ler `/status` para isso.

Testes oficiais (rode e reporte os números reais):
`cd frontend && npm test` e `node --test tests/*.test.mjs tests/*.test.mts`.
Sem inventário antes de publicar; um publicador só; PR #24 não mergear sem
aprovação explícita do dono. Plano Copilot pago não confirmado — não afirmar
que estes perfis estão ativos sem o dono confirmar.
