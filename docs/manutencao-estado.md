# Estado de manutenção — contrato backend → frontend

Fonte real de verdade (nada simulado): tabela singleton
`public.manutencao_estado` no Supabase, escrita só pela RPC
`manutencao_definir` (executável apenas por `service_role`), atrás da
Edge Function `manutencao` com o RBAC admin existente
(`_shared/identidade.ts` → `ehAdmin`: role/tier admin ou e-mail
verificado em `ADMIN_EMAILS`). Histórico/auditoria em
`public.manutencao_historico`, gravado na mesma transação.

> Estado: publicado na fila única 2026-12-31 (migration + função);
> antes de aplicar, o GET responde fail-open "não medido" e o POST
> 503 honesto. Rota na seção 3 do `AGENTS.md`.

## Leitura pública (somente leitura)

`GET /functions/v1/manutencao` — **contrato único** (o frontend NÃO
lê `/status`, que é saúde de modelos; nem `previsao_fim`, nem
componentes `{nome,estado,ms}`). Sem login lê o estado; com sessão
de admin, `bypass_permitido:true` (calculado no servidor por
requisitante). `Cache-Control: no-store` **sempre** — cache público
vazaria o bypass do admin e atrasaria o desligar.

```json
{
  "ok": true,
  "medido": true,
  "modo": "manutencao",
  "bypass_permitido": false,
  "auto_desligado": false,
  "bloquear_uso": true,
  "somente_leitura": false,
  "degradado": false,
  "mensagem": "Estamos mexendo no código. Volte já já.",
  "inicio": "2026-12-31T21:40:00.000Z",
  "previsao_retorno": null,
  "expira_em": null,
  "componentes": ["chat", "modelos"],
  "versao": 7,
  "atualizado_em": "2026-12-31T21:40:00.000Z",
  "verificado_em": "2026-12-31T21:40:10.000Z",
  "fonte": "supabase:manutencao_estado"
}
```

| Campo | Significado |
|---|---|
| `medido` | `true` = veio da tabela real. `false` = não foi possível medir (ver fail-open). |
| `modo` | `normal` \| `manutencao` \| `somente_leitura` \| `degradado`; `null` quando não medido. |
| `bloquear_uso` | `true` só em `manutencao` (tela cheia de manutenção). |
| `somente_leitura` | `true` só em `somente_leitura` (lê, não escreve/envia). |
| `degradado` | `true` só em `degradado` (banner de instabilidade, uso liberado). |
| `mensagem` | Texto **puro** do admin (servidor remove marcação `<…>`; RPC recusa `< >`); renderizar como texto/`textContent`, nunca HTML. |
| `bypass_permitido` | Calculado **no servidor** p/ o requisitante: `true` só p/ admin autenticado fora do normal. Cliente não infere papel. |
| `expira_em` / `auto_desligado` | Prazo duro opcional: vencido, o modo efetivo volta a `normal` sozinho (sem cron) e `auto_desligado:true`. |
| `inicio` | Quando saiu do `normal` (mudança de modo dentro da manutenção mantém o início original). |
| `previsao_retorno` | ISO ou **`null` = sem previsão**. Nunca inventar ETA no frontend: sem previsão, não mostrar relógio/contagem. |
| `componentes` | Slugs afetados (ex.: `chat`, `modelos`, `email`); `[]` em `normal`. |
| `versao` | Incrementa a cada mudança real; serve p/ detectar troca sem comparar texto. |
| `verificado_em` / `fonte` | Quando esta resposta foi montada e de onde veio (`indisponivel` no fail-open). |

### Fail-open (status indisponível)

Se a tabela não existir, der erro ou passar de 3s, o GET responde
**200** assim — o site **não** trava por erro do próprio status e
**não** finge `normal`:

```json
{
  "ok": true, "medido": false, "modo": null,
  "rotulo": "não medido/indisponível",
  "bloquear_uso": false, "somente_leitura": false, "degradado": false,
  "mensagem": null, "inicio": null, "previsao_retorno": null,
  "componentes": [], "versao": null, "atualizado_em": null,
  "verificado_em": "…", "fonte": "indisponivel",
  "erro_codigo": "status_indisponivel"
}
```

Frontend: `medido=false` → nenhuma tela, app segue (fail-open
honesto). Polling 60s no normal / 15s fora dele, pausado com aba
oculta. Na tela bloqueante o app fica **montado e oculto** atrás
(drenagem: rascunho/composer/stream preservados, nada desmonta).
Página estática de contingência: `frontend/public/manutencao.html`
(lê o mesmo contrato, `textContent`, no-store).

Leitura direta alternativa (RLS): `anon`/`authenticated` têm só
`SELECT` em `manutencao_estado` via PostgREST
(`GET /rest/v1/manutencao_estado?id=eq.1`). Escrita por PostgREST é
impossível (sem policy de escrita + grants revogados). O caminho
oficial é a função, pelo cache e pelo fail-open padronizado.

## Escrita (só admin)

`POST /functions/v1/manutencao` com sessão de admin (`x-session` do
login por código ou JWT). Sem login → 401; logado não-admin → 403.

```json
{
  "modo": "manutencao",
  "mensagem": "Estamos mexendo no código. Volte já já.",
  "previsao_retorno": null,
  "componentes": ["chat", "modelos"]
}
```

- `modo`: um dos quatro. Fora de `normal`, `mensagem` é obrigatória
  (máx. 500 caracteres).
- `previsao_retorno`: ISO futuro **ou `null`** (sem previsão). Data
  passada/inválida → 400.
- `componentes`: slugs `[a-z0-9_-]`, máx. 12, sem duplicata.
- `expira_em` (ISO futuro, máx. 7 dias) ou `prazo_minutos`: prazo
  duro de auto-desligar. Omitir = sem prazo (só admin desliga).
  `previsao_retorno` continua sendo só informação (ETA), não prazo.
- Voltar ao normal: `{"modo":"normal"}` — limpa mensagem, previsão
  e componentes.
- Resposta: `{ok:true, alterado:bool, estado:{…contrato acima…}}`.
  `alterado:false` = já estava exatamente assim (sem auditoria nova).
- Migration não aplicada → 503 `erro_codigo:"migration_pendente"`,
  nada alterado.

## Histórico (só admin)

`GET /functions/v1/manutencao?historico=1` → últimas 50 mudanças:
`modo_de`, `modo_para`, `mensagem`, `previsao_retorno`,
`componentes`, `ator_account_id`, `ator_rotulo`, `criado_em`.
Tabela sem policies: só `service_role` lê.

## Como ligar/desligar de verdade (admin)

Pré-requisito único, na janela da fila: aplicar a migration
`20270102010000_manutencao_estado.sql` e deployar a função
`manutencao` (`--no-verify-jwt`, como no `config.toml`).

1. Entrar no SKYNETchat com a conta admin.
2. Ligar: `POST /functions/v1/manutencao` com o corpo acima
   (pelo painel ADM quando a tela existir; até lá, chamada
   autenticada equivalente). Conferir `alterado:true`.
3. Verificar como visitante: `GET /functions/v1/manutencao` mostra o
   modo novo na hora (`no-store`) — e a tela correspondente.
4. Desligar: `POST {"modo":"normal"}` e repetir a verificação.
5. Auditoria: `GET ?historico=1` mostra quem ligou/desligou e quando.

## Imposição no servidor (não é só tela)

`_shared/manutencao-guard.ts` (`decidirBloqueio` puro em
`_shared/manutencao.ts`): em `manutencao`/`somente_leitura`, escrita
de não-admin recebe **503 + `Retry-After` + `no-store`** em chat
(antes de quota/stream/modelo), conversas (POST/PATCH/DELETE; GET
drena), auth (cadastro/alterações; **login/logout/recovery sempre
passam** — admin nunca trancado fora, break-glass p/ desligar),
auth-code (signup; login/recover passam), automações
(run: não-admin; tick: `sistema=true`, pausa mesmo interno),
mídia/imagem/vídeo (antes de quota) e agent/agent-exec. Admin
(`ehAdmin`) sempre passa. `degradado` não bloqueia. Não medido =
fail-open (não bloqueia). `Retry-After` é dica de retry (60s sem
previsão; até a previsão/prazo, teto 3600s), não promessa.

Expansão da integração (2026-12-31, decisão padrão segura registrada):
o guard também cobre as escritas de memorias, email, integracoes, crm,
lembretes, skills, mcp, api, computer, sandbox, permissoes, conectores
e print (GET/HEAD drena; admin passa). Defaults: prazo opcional com
teto de 7 dias, bypass só admin, suporte/e-mail bloqueado p/ não-admin
durante manutenção (admin mantém). `conta-excluir` NÃO é bloqueada
(direito do usuário de apagar a própria conta). O agente Node do
Render também lê o estado (`modoManutencaoRender`, cache 15s,
fail-open): ferramentas pausam em manutenção/somente-leitura, exceto
tier admin/dev repassado pela edge; `/health` segue respondendo.
