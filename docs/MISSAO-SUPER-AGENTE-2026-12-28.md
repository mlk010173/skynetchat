# Missão Super Agente — 2026-12-28

Branch local `missao/super-agente` a partir da main `80de17f`, integrando 4 frentes.
Sem push e sem deploy de Edge Functions (token Supabase de lado por decisão do Pedro).

## Fases
1. Auditoria: matriz em `MATRIZ-VERIFICACAO-2026-12-28.md` e schema em `AUDITORIA-SCHEMA-MEMORIA-OBS-2026-12-28.md`.
2. Segurança: diag/agent/email protegidos (rodada anterior), anti-SSRF, scanner de segredos no bundle + CI, validação/rate limit, conteúdo externo não confiável.
3-4. Agent Core: `supabase/functions/_shared/agent-core/` (orquestrador, modos, roteador, provedores) ligado ao chat/router sem quebrar contrato.
5. Model Router: registro dinâmico por especialidade, fallback, retry backoff, timeout, circuit breaker, concorrência, latência EWMA; modos Automático/Leve/Máximo no backend e na tela.
6. Memória: Memory Engine ligado a `memoria_itens`/pgvector, migração aditiva em arquivo (não aplicada), RLS por usuário, privacidade/exclusão.
7. Tool Engine + 10 agentes: `server/engine/` com registry/schema/permissões, agentes especializados reais, rotas `/engine/*`.
8. Task Engine: estados completos, progresso, cancelamento, retry, idempotência; persistência depende de aplicar migração e ligar hooks ao Supabase.
9. Frontend: etapas/ferramentas/modelo/fontes visíveis, cancelar de verdade, raciocínio privado fechado, configurações de inteligência, responsivo/a11y.
10. Testes: frontend 244/244, Node 89/89, build ok, bundle sem segredo. CI em `.github/workflows/ci.yml` (roda após push).

## Bloqueios nomeados
- Deploy das Edge Functions e aplicação das migrações: token Supabase (deixado de lado pelo Pedro).
- `skynetchat.net` serve outro app (SvelteKit/Cloudflare); unificar exige adicionar domínio na Vercel e ajustar DNS pelo Pedro.
- Revisão do modo Máximo ainda não executa segunda passada; persistência de tarefas depende da migração; embeddings 1536×2048 a unificar; Cosmos3/Pollinations vídeo dependem de acesso/secret.
