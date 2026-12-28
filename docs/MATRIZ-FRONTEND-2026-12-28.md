# Matriz "funciona de verdade?" — frontend/painel dev (2026-12-28)

Evidência ao vivo nesta data: site `skynetchat-xi.vercel.app` 200 (0,75s);
Render `/health` 200 (0,74s); função `status` ok, banco ok, Render 126ms,
provedor de modelos 103ms, imagem NVIDIA 102ms, fallback Pollinations 1014ms;
modelos medidos 17, saudáveis 9; secrets presentes: resend/gmail/agente,
ausente: huggingface. Sem `dangerouslySetInnerHTML`/`innerHTML`/`eval` no
frontend (grep) — saída de ferramentas é texto React escapado.

## Rotas do frontend
| Rota | Classe | Evidência / dependência |
|---|---|---|
| `/` Home (chat) | funciona | função `chat` pública (verify_jwt=false), streaming com timeout/retry |
| `/login` `/sign-up` `/recovery` `/reset-password` | funciona | Supabase Auth + `auth-code` |
| `/dashboard` `/account` `/settings` | funciona c/ login | ProtectedRoute; Dashboard lê `conversations` |
| `/computador` `/inspecionar` | depende de login + Render | função `computer` exige JWT; navegador real no worker; sem login agora avisa |
| `/devtool` | depende de login (ferramentas) | função `devtool` exige JWT; painel de saúde (`status`) é público |
| `/codex` (Sandbox) | depende de login | função `sandbox` exige JWT; página já tinha aviso |
| `/integracoes` | depende de login (status) + vitrine (catálogo) | função `integracoes` 401 sem JWT (verificado); catálogo abaixo é só vitrine |
| `/ferramentas` | funciona | roda no navegador (FerramentasAgente), sem chave |
| `/widgets` | funciona | widgets client-side; alguns chamam APIs públicas (clima/GitHub) |
| `/crm` `/lembretes` `/permissoes` `/arquivo` | depende de login | funções `crm`/`lembretes`/`permissoes` exigem JWT |
| `/terms` `/privacidade` `/site-permissions` | funciona | estáticas |
| `*` | funciona | redireciona para `/` |

## Conectores: real × vitrine
- **Reais (testados ao vivo na função `integracoes`/`status`)**: agente Render,
  provedor de modelos NVIDIA, gerador de imagem NVIDIA, fallback Pollinations,
  banco Supabase, e-mail (Resend/Gmail configurados), terminal sandbox,
  navegador do Computador.
- **Só vitrine**: os **568** itens de `frontend/src/data/connectors.json` são
  todos `status: "catalog_only"` (contagem verificada) — nenhum está conectado;
  a UI já dizia isso, mas o componente não era montado em nenhuma página
  (invisível). Agora abre sob demanda em `/integracoes`, rotulado "só vitrine".
- **Depende de secret**: Hugging Face (`HF_TOKEN` ausente no `status`) —
  recurso dependente fica desligado até configurar no painel Supabase.
- **Atenção**: 8 de 17 modelos medidos em cooldown/falha; uso 24h registrou
  2 chamadas com 2 erros na amostra do `api_log` (amostra pequena).
