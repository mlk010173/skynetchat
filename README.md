# SKYNET — ALPHA

> **Modo ALPHA (decisão do dono, 2026-12-31):** produto em teste ativo. Funcionalidades podem mudar, falhar ou ficar indisponíveis; limites e erros são mostrados honestamente, sem simulação. Não é lançamento estável.

Chat de IA com estética de terminal (preto/vermelho), **100% código novo e próprio** — sem código,
assets ou interface capturados de qualquer outro site. Tudo é real: servidor, banco, contas, login,
recuperação de senha e chat.

**No ar:** https://skynetchat-xi.vercel.app (oficial) · espelho https://mlk010173.github.io/skynetchat/

## Arquitetura

| Camada | Tecnologia |
|---|---|
| Frontend | **React 18 + Vite** em `frontend/`, compilado para `site/` (HashRouter) |
| Publicação | **Vercel** (origem oficial: https://skynetchat-xi.vercel.app) e espelho no **GitHub Pages** |
| Backend | **Edge Functions do Supabase** em `supabase/functions/` (`chat`, `api`, `mcp`, `auth`, `conversations`, `sandbox`, `devtool`, …) |
| Agente | Node em `server/agent.mjs` no **Render** (`skynet-agent.onrender.com`, exige `AGENT_TOKEN`) |
| Conta + histórico | Supabase Auth (e-mail/senha **e** código de 12 dígitos) + Postgres com Row Level Security |
| Chat | qualquer provedor compatível com a API OpenAI (OpenAI, Groq, OpenRouter…) — resposta em **streaming** |
| Busca | **full-text em português** (tsvector + GIN) por título e conteúdo das mensagens |
| Memória | **pgvector**: embeddings por mensagem; o agente lembra de conversas passadas |
| Tempo real | **Supabase Realtime**: histórico sincronizado entre dispositivos |
| Limpeza | **pg_cron**: rotina horária que apaga requisições anônimas antigas |
| Testes | `node --test` (built-in) + `tsc --noEmit` |

> Esta é a arquitetura vigente. O texto antigo descrevia um app Next.js que não existe mais no
> repositório: o frontend atual é `frontend/` (Vite) e o que está publicado é `site/`.

```
Browser ──> Edge Functions (Supabase) ──> Provedor de IA
   │              │
   └── Supabase Auth (login/logout/recuperação)
                  └── Postgres (conversas, mensagens, rate limit) com RLS
```

## Funcionalidades

- **Chat real** com o modelo escolhido (o seletor troca o modelo de verdade)
- **Streaming** com efeito de digitação (SSE palavra a palavra)
- **Busca no histórico** por título ou conteúdo das mensagens
- **Memória de longo prazo**: mensagens recebem embeddings (1536d) e conversas novas
  recebem contexto das mais parecidas de conversas antigas (`match_memories`)
- **Sincronização em tempo real** entre abas/dispositivos (canal `conversations`)
- **Modo anônimo**: sem conta, limite de 20 mensagens/hora por IP (persistido no banco)
- **Contas reais**: cadastro, login, logout, esqueci a senha e redefinição por email
- **Histórico persistido** com RLS (cada usuário só acessa as próprias conversas)
- **Temas** BLACK/WHITE persistidos no navegador
- **Zero simulação**: itens ainda não implementados aparecem como "EM BREVE" e avisam honestamente

## Estrutura

```
frontend/
  src/
    pages/                       # rotas React e telas
    components/                 # interface reutilizável
    lib.js                      # chamadas Supabase/Render
    auth.jsx                    # autenticação
  tests/                         # testes Vitest
site/                            # build estático publicado
supabase/
  schema.sql                     # schema + índices + RLS (versionado e reproduzível)
  functions/
    chat/index.ts                # chat real: auth opcional, rate limit, memória vetorial, streaming SSE
    models/index.ts              # lista de modelos + estado honesto da IA
    conversations/index.ts       # listar/abrir/renomear/apagar/buscar conversas
    mock-llm/index.ts            # emulador OpenAI-compatível para testes E2E (sem IA real)
tests/                           # testes unitários (node --test)
```

## Variáveis de ambiente

Veja `.env.example`.

**Frontend** (públicas, definidas no build Vite):
`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_AGENT_URL` (opcional)

**Edge Functions** (secrets no dashboard do Supabase → Edge Functions → Secrets):
`OPENAI_API_KEY` (obrigatória para o chat responder), `OPENAI_BASE_URL`, `SKYNET_MODELS`,
`SKYNET_EMBEDDING_MODEL` (padrão `text-embedding-3-small`, 1536 dimensões)

## Desenvolvimento local

```bash
cd frontend
npm install
cp ../.env.example .env.local
npm run dev
```

As edge functions ficam em `supabase/functions/` — aponte as chamadas de dev para o
projeto Supabase configurando `VITE_SUPABASE_URL`.

## Publicar (deploy)

1. Banco: rode `supabase/schema.sql` no SQL Editor do projeto Supabase
2. Secrets: configure `OPENAI_API_KEY` (e opcionais) nos secrets das funções
3. Build do site estático:
   ```bash
   cd frontend
   VITE_SUPABASE_URL=https://<ref>.supabase.co \
   VITE_SUPABASE_ANON_KEY=<anon> \
   npm run build
   cp -r dist ../site/
   ```
4. O push na `main` publica o conteúdo de `site/` pelo GitHub Pages e a Vercel.

## Segurança

- `SUPABASE_SERVICE_ROLE_KEY` e `OPENAI_API_KEY` vivem apenas nas edge functions — nunca no frontend
- RLS no banco + verificação de dono em cada função (duas camadas)
- Rate limit anônimo por IP persistido no banco (20 msgs/hora)
- Mensagens limitadas a 4000 caracteres; contexto a 30 mensagens
- CORS restrito nos métodos; JWT validado em toda operação autenticada

MIT

## 🤖 Sistema de Agente (AGENT.md / CELEBRO.md / SKILL.md)

O repositório é autodocumentado para agentes de IA trabalharem nele com segurança:

- **AGENT.md** — manual de operações: arquitetura, comandos, regras de ouro, protocolo de verificação e soluções de problemas conhecidos.
- **CELEBRO.md** — protocolo de raciocínio profundo: ciclo observar→orientar→decidir→agir, análise de causa raíz e arquivo de casos reais resolvidos.
- **SKILL.md** — catálogo de habilidades: navegador automático (Playwright E2E), pesquisa avançada, terminal/CMD, MCP (mcp.json incluído), DevTools e checklists de entrega.
- **tests/e2e-login.mjs** — E2E real contra produção: `npm run e2e` (1ª vez: `npx playwright install chromium`).

## Baixar o app (Android)

APK assinado, modo app (janela nativa do site, sem barra de endereço):

**[skynet-1.0.0.apk](https://github.com/mlk010173/skynetchat/releases/download/android-v1.0.0/skynet-1.0.0.apk)**

- Pacote `ai.skynet.chat` · Android 7+ (minSdk 24) · 2,5 MB
- Código da casca Android em [`android/`](android/) com instruções de build
- O site continua publicado só no GitHub Pages: https://mlk010173.github.io/skynetchat/
