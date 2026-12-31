# Catálogo e estratégia de conectores

`frontend/src/data/connectors.json` contém 568 entradas em categorias; `integrations/registry.json` é a cópia canônica para backend/catalogação. Desde 2026-12-31 cada entrada tem status honesto auditado (`ativo` 32 sem chave com teste real, `requer_chave` 441, `requer_instancia` 84, `invalido` 7, `catalog_only` 2, `capacidade_interna` 2) — ver `docs/conectores-publicos.md`. Regenerar com `scripts/generate-catalog.py` apaga a classificação: rodar `node scripts/classificar-conectores.mjs` logo depois.

## Como transformar uma entrada em integração real

1. Criar um adaptador backend em `server/connectors/<id>.mjs` (ou Edge Function dedicada quando fizer sentido).
2. Definir contrato de entrada/saída tipado, limites de tamanho e timeout, validação de URL, retries limitados e tratamento de erros sem vazar dados.
3. Configurar credenciais no secret manager do Render/Supabase/Vercel, nunca em `VITE_*`, `NEXT_PUBLIC_*` ou no JSON do catálogo.
4. Para OAuth, usar state/PKCE, callbacks HTTPS, scopes mínimos, armazenamento cifrado, revogação/desconexão e proteção contra CSRF.
5. Para ações com efeito (enviar e-mail, apagar arquivo, criar cobrança, enviar mensagem), mostrar ao usuário o resumo/escopo e pedir confirmação explícita.
6. Criar testes: sucesso, credencial ausente, token expirado, rate-limit, payload inválido, timeout, SSRF, autorização cruzada entre usuários e revogação.
7. Somente depois dos testes, mudar o status para `available` e mostrar botão de conectar. O front-end não deve exibir “conectado” só porque a entrada existe no JSON.

## Sugestão de implementação por ondas

- **Onda 1 — APIs internas/de infraestrutura:** GitHub, Vercel, Render, Supabase, Hugging Face. São os serviços que já fazem parte do fluxo de desenvolvimento do SKYNETchat.
- **Onda 2 — IA e pesquisa:** OpenAI-compatible providers, NVIDIA NIM, Groq, OpenRouter, Tavily/Exa/Brave Search, Pinecone/Qdrant/Weaviate.
- **Onda 3 — automação:** webhooks genéricos, n8n, Make, Pipedream e MCP servers, começando em modo read-only.
- **Onda 4 — produtividade/comunicação:** Notion, Google Drive/Calendar, Slack, Discord e provedores de e-mail.
- **Onda 5 — ações financeiras ou destrutivas:** pagamentos, CRM de escrita, envio em redes sociais e exclusão de dados — só após revisão de segurança e consentimento em cada ação.

O catálogo é uma fundação de interface e metadados; ele não autoriza automaticamente serviços externos nem cria credenciais.

## Metadados de acesso e condições de uso

Entradas revisadas trazem `kind` (`service` ou `capability`), `access`
(`public_read`, `conditional_terms`, `api_key`, `capability` ou
`api_key_or_oauth2`) e `usageNote` com limites/condições que mudam a decisão
(patch de metadados, passo 1, integrado em 2026-12-31; o gerador emite esses
campos e `scripts/classificar-conectores.mjs` os preserva ao aplicar o status).
MCP Server, HTTP API, Webhooks e Cron/Scheduler são capacidades genéricas, não
serviços conectáveis. OpenRouteService exige chave. Open-Meteo, BBC RSS e
Google News RSS têm condição não comercial/pessoal no caminho sem chave;
Nominatim público tem teto estrito e não deve virar geocodificador genérico
de plataforma. `ativo` (= `available`) só depois de adaptador backend e testes
de sucesso, timeout, 429 e payload inválido — feito para os 32 sem chave em
`docs/conectores-publicos.md`.
