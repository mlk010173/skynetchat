#!/usr/bin/env bash
# SKYNETchat · publica as Edge Functions da melhoria geral no Supabase.
#
# Pré-requisito: token pessoal do Supabase (Account → Access Tokens),
# guardado no cofre seguro e injetado no ambiente — nunca no chat/repo:
#   export SUPABASE_ACCESS_TOKEN=<redacted>
#   ./scripts/deploy-funcoes.sh [PROJECT_REF]
#
# Antes de publicar, baixa as versões em produção para
# /tmp/skynet-producao-<data> (comparação/drift) e lista os nomes dos
# secrets configurados (sem valores).
set -euo pipefail
cd "$(dirname "$0")/.."

REF="${1:-${SUPABASE_PROJECT_REF:-rkgwhhtenfozdwzpvxjj}}"
FUNCOES=(chat models status api mcp imagem diag agent email memorias agent-exec)
SUPABASE_BIN="${SUPABASE_BIN:-supabase}"
command -v "$SUPABASE_BIN" >/dev/null 2>&1 || SUPABASE_BIN="$HOME/workspace/tools/supabase"

if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ]; then
  echo "falta SUPABASE_ACCESS_TOKEN (Account → Access Tokens no painel do Supabase)"
  exit 1
fi

echo "· conferindo o token"
"$SUPABASE_BIN" projects list >/dev/null
echo "  ✓ token válido"

echo "· nomes dos secrets em produção (sem valores)"
"$SUPABASE_BIN" secrets list --remote="$REF" || true

BACKUP="/tmp/skynet-producao-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
echo "· baixando versões em produção para $BACKUP"
for f in "${FUNCOES[@]}"; do
  (cd "$BACKUP" && "$SUPABASE_BIN" functions download "$f" --remote="$REF" --use-api --workdir "$BACKUP" >/dev/null 2>&1) \
    && echo "  ✓ $f" || echo "  ! $f não baixou (segue o deploy)"
done

echo "· publicando ${#FUNCOES[@]} funções no projeto $REF"
for f in "${FUNCOES[@]}"; do
  echo "  → $f"
  "$SUPABASE_BIN" functions deploy "$f" --remote="$REF" --use-api --yes
done

echo
echo "✓ publicado. Conferir: /models e /status rápidos, diag sem token = 401,"
echo "  imagem POST {} = 400 rápido, chat respondendo."
