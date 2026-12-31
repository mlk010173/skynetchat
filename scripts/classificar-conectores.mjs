// Reclassificação honesta do catálogo de 568 conectores (2026-12-31).
// Antes: todos "catalog_only", inclusive APIs públicas sem chave e serviços
// mortos. Agora cada entrada tem um status verificável:
//   ativo            adaptador real sem chave (supabase/functions/conectores)
//                    ou já operando no produto (mcp-server, cron-scheduler)
//   requer_chave     precisa de API key/OAuth do usuário (secret no backend)
//   requer_instancia software/lib/protocolo que roda em instância própria
//   invalido         serviço encerrado ou entrada duplicada (evidência na nota)
//   catalog_only     genérico sem adaptador seguro definido (webhooks/http-api)
// Idempotente: lê os dois JSONs do catálogo e reaplica a classificação.
// Uso: node scripts/classificar-conectores.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { IDS_PUBLICOS, CONECTORES_PUBLICOS } from "../supabase/functions/_shared/conectores-publicos.ts";

// Capacidades genéricas/internas (decisão 2026-12-31, item D): operam no
// produto, mas NÃO são conectores de serviço — status próprio, fora da
// contagem de ativos.
const CAPACIDADE_INTERNA = {
  "mcp-server": "Capacidade interna: servidor MCP real em supabase/functions/mcp e no agente Render (/mcp), com autenticação por chave da API pública. Conectar servidores MCP de terceiros exige desenho de auth/sandbox/permissões por ferramenta.",
  "cron-scheduler": "Capacidade interna: automações agendadas reais (automations-tick/automations-run + tabela automations). Não é integração externa.",
};

const INVALIDOS = {
  "pocket": "Inválido: Pocket encerrado pela Mozilla em 2025-07-08; API desativada em 2025-11-12 (support.mozilla.org, conferido 2026-12-31).",
  "bing-search-api": "Inválido: Bing Search APIs aposentadas pela Microsoft em 2025-08-11, instâncias descomissionadas (conferido 2026-12-31).",
  "bing-news-search": "Inválido: mesma família Bing Search aposentada em 2025-08-11 (conferido 2026-12-31).",
  "fauna": "Inválido: serviço hospedado da Fauna desligado em 2025-05-30, contas apagadas (conferido 2026-12-31).",
  "sendinblue-legacy": "Inválido/duplicado: Sendinblue virou Brevo em 2023-05-04; a entrada válida é 'brevo'.",
  "brave-search-api": "Inválido/duplicado: mesmo serviço da entrada 'brave-search'.",
  "exa-search": "Inválido/duplicado: mesmo serviço da entrada 'exa'.",
};

// Software que se instala/roda, biblioteca ou protocolo: não há API pública
// hospedada do fornecedor para "conectar" — precisa de instância própria.
const REQUER_INSTANCIA = new Set((
  "ollama lm-studio vllm litellm langfuse arize-phoenix ragas deepeval trulens " +
  "chroma milvus elasticsearch opensearch meilisearch typesense qdrant " +
  "nextcloud minio sftp webdav postgresql mysql mariadb sqlite redis duckdb " +
  "node-red activepieces playwright puppeteer apache-airflow kestra temporal " +
  "windmill dagster prefect inngest trigger-dev " +
  "matrix mattermost rocket-chat zulip jitsi smtp web-push signal-gateway-próprio " +
  "woocommerce magento-adobe-commerce prestashop opencart shopware saleor medusa-js " +
  "matomo metabase apache-superset grafana prometheus opentelemetry-collector " +
  "keycloak authentik casdoor better-auth passkeys-webauthn fusionauth " +
  "tesseract-ocr h5p moodle ghost statusinvest-adaptador-próprio quizlet-integração-autorizada " +
  "gitea jenkins docker-engine kubernetes argo-cd suitecrm odoo-crm " +
  "clickhouse influxdb timescaledb questdb baserow nocodb"
).split(" "));

// Genéricos sem adaptador seguro: proxy HTTP aberto seria SSRF; webhook
// genérico exige desenho de assinatura/allowlist antes de ativar.
const CATALOG_ONLY = {
  "webhooks": "Catálogo: genérico. Ativar exige desenho de assinatura, allowlist e retry — não é um serviço conectável direto.",
  "http-api": "Catálogo: genérico. Proxy HTTP aberto seria risco de SSRF; a ferramenta 'abrir' do agente já cobre leitura de página pública com anti-SSRF.",
};

// Evidência de teste ao vivo (2026-12-31) para quem o catálogo antigo marcava
// errado nos dois sentidos.
const NOTAS_CHAVE = {
  "openrouteservice": "Requer chave: catálogo antigo dizia sem credencial; teste real sem chave respondeu HTTP 401 (Authorization field missing).",
  "github": "Requer chave (token): API pública sem token estourou o rate limit do IP compartilhado no teste (HTTP 403); uso confiável exige token no backend.",
  "openalex": "Requer chave (gratuita): sem chave respondeu HTTP 429 (orçamento diário compartilhado esgotado) no teste de 2026-12-31.",
  "semantic-scholar": "Requer chave (gratuita): sem chave respondeu HTTP 429 no teste de 2026-12-31.",
  "the-guardian-api": "Requer chave: chave 'test' antiga não funciona mais (HTTP 401 no teste de 2026-12-31).",
  "reddit-api": "Requer chave/OAuth: leitura pública sem autenticação respondeu HTTP 403 no teste de 2026-12-31.",
  "alpha-vantage": "Requer chave: sem chave só a chave 'demo' (símbolo IBM) responde; uso real exige chave própria.",
  "newsapi": "Requer chave: teste sem chave respondeu HTTP 401 (apiKeyMissing).",
  "gnews": "Requer chave: teste sem chave respondeu HTTP 400 (sem apikey).",
};

const exemploPorId = new Map(CONECTORES_PUBLICOS.map((c) => [c.id, c.exemplo]));
const descricaoPorId = new Map(CONECTORES_PUBLICOS.map((c) => [c.id, c.descricao]));
const condicoesPorId = new Map(CONECTORES_PUBLICOS.map((c) => [c.id, c.condicoes ?? null]));

function classificar(c) {
  const base = { ...c };
  delete base.exemplo;
  delete base.condicoes;
  if (IDS_PUBLICOS.includes(c.id)) {
    return {
      ...base, status: "ativo", requiresSetup: false, credentialsExpected: false,
      integrationMode: "public_api_no_key", capabilities: ["discover", "executar"],
      exemplo: exemploPorId.get(c.id),
      condicoes: condicoesPorId.get(c.id),
      note: `Ativo sem chave: ${descricaoPorId.get(c.id)}. Adaptador real em supabase/functions/conectores, testado ao vivo em 2026-12-31 (docs/conectores-publicos.md). No ar após merge+deploy da função.`,
    };
  }
  if (CAPACIDADE_INTERNA[c.id]) {
    return { ...base, status: "capacidade_interna", requiresSetup: false, credentialsExpected: false, capabilities: ["discover"], note: CAPACIDADE_INTERNA[c.id] };
  }
  if (INVALIDOS[c.id]) {
    return { ...base, status: "invalido", requiresSetup: false, credentialsExpected: false, capabilities: ["discover"], note: INVALIDOS[c.id] };
  }
  if (CATALOG_ONLY[c.id]) {
    return { ...base, status: "catalog_only", requiresSetup: true, credentialsExpected: false, capabilities: ["discover"], note: CATALOG_ONLY[c.id] };
  }
  if (REQUER_INSTANCIA.has(c.id)) {
    return {
      ...base, status: "requer_instancia", requiresSetup: true, credentialsExpected: true,
      capabilities: ["discover", "configure_adapter"],
      note: "Requer instância própria: conecta num servidor/instância do usuário (auto-hospedado, loja/homeserver próprio ou biblioteca local), não numa API pública sem credencial. Não está conectado.",
    };
  }
  return {
    ...base, status: "requer_chave", requiresSetup: true, credentialsExpected: true,
    capabilities: ["discover", "configure_adapter"],
    note: NOTAS_CHAVE[c.id] ?? "Requer chave: precisa de API key/OAuth do usuário guardada como secret no backend + adaptador e testes antes de operar. Não está conectado.",
  };
}

for (const caminho of ["frontend/src/data/connectors.json", "integrations/registry.json"]) {
  const catalogo = JSON.parse(readFileSync(caminho, "utf8"));
  catalogo.connectors = catalogo.connectors.map(classificar);
  const contagem = {};
  for (const c of catalogo.connectors) contagem[c.status] = (contagem[c.status] ?? 0) + 1;
  catalogo.schemaVersion = 2;
  catalogo.generatedAt = "2026-12-31";
  catalogo.total = catalogo.connectors.length;
  catalogo.contagem = contagem;
  catalogo.important =
    "Status honesto por entrada: 'ativo' (= available) só com adaptador real sem chave e teste ao vivo passando; 'capacidade_interna' = genérico já no produto (MCP/cron), não é conector de serviço; " +
    "'requer_chave'/'requer_instancia' = NÃO conectado, aguarda credencial/instância do usuário; " +
    "'invalido' = encerrado ou duplicado; 'catalog_only' = genérico sem adaptador seguro. Ver docs/conectores-publicos.md.";
  writeFileSync(caminho, JSON.stringify(catalogo, null, 2) + "\n");
  console.log(caminho, catalogo.total, contagem);
}
