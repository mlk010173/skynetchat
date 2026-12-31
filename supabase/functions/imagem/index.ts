// imagem — geração de imagem pelo nosso backend.
// Cadeia: NVIDIA genai/flux (principal) -> Pollinations (sem chave) como
// último recurso. A etapa Hugging Face foi removida: HF_TOKEN não existe no
// painel e o host api-inference.huggingface.co foi descomissionado.
//
// Orçamento total da requisição: 50s (NVIDIA até ~28s, Pollinations até
// ~20s, sempre respeitando o prazo restante). O corpo é validado ANTES de
// consumir quota: POST vazio/sem prompt responde 400 na hora, sem gastar
// quota nem pendurar. Se a RPC de quota falhar, degrada para o Pollinations
// (grátis) em vez de 503 — a chave NVIDIA só é usada com quota confirmada.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corpoImagemNvidia, dimensoesFlux2, MODELOS_IMAGEM, prepararPrompt } from "../_shared/midia-geracao.ts";
import { resolverIdentidade } from "../_shared/identidade.ts";
import { ferramentaBloqueada, registrarAprovacaoLeve } from "../_shared/permissoes.ts";

const K = Deno.env.get("OPENAI_API_KEY") ?? "";
const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const admin = SUPA_URL && SERVICE_ROLE
  ? createClient(SUPA_URL, SERVICE_ROLE, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;
const LIMITE_IMAGENS_HORA = 5;

const ORCAMENTO_TOTAL_MS = 50_000;
const TIMEOUT_NVIDIA_MS = 28_000;
const TIMEOUT_POLLINATIONS_MS = 20_000;
const TIMEOUT_QUOTA_MS = 5_000;

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info, x-session",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (c: number, b: unknown) =>
  new Response(JSON.stringify(b), { status: c, headers: { ...cors, "content-type": "application/json" } });

type Quota =
  | { estado: "ok" }
  | { estado: "excedida" }
  | { estado: "indisponivel" }; // RPC falhou/sem config -> só Pollinations

async function quotaDeImagem(req: Request): Promise<Quota> {
  if (!admin) return { estado: "indisponivel" };
  const rawIp = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ??
    req.headers.get("x-forwarded-for") ?? "desconhecido";
  const ip = rawIp.split(",")[0].trim().slice(0, 128) || "desconhecido";
  try {
    const { data, error } = await admin
      .rpc("consume_image_quota", { p_ip: ip, p_limit: LIMITE_IMAGENS_HORA })
      .abortSignal(AbortSignal.timeout(TIMEOUT_QUOTA_MS));
    if (error) return { estado: "indisponivel" };
    return data === true ? { estado: "ok" } : { estado: "excedida" };
  } catch {
    return { estado: "indisponivel" };
  }
}

// Modelos e payloads vivem em _shared/midia-geracao.ts (núcleo puro testado):
// o flux2 recebe width/height do enum oficial da NVIDIA conforme o aspecto
// (antes ia só {prompt} e saía sempre quadrado) e steps com teto 4.
const MODELOS = MODELOS_IMAGEM;
const MODELO_PADRAO = "flux2";

const DIMENSOES: Record<string, [number, number]> = {
  "1:1": [1024, 1024],
  "16:9": [1280, 720],
  "9:16": [720, 1280],
  "4:3": [1024, 768],
  "3:4": [768, 1024],
};

function base64De(buf: Uint8Array): string {
  let bin = "";
  const PASSO = 0x8000;
  for (let i = 0; i < buf.length; i += PASSO) {
    bin += String.fromCharCode(...buf.subarray(i, i + PASSO));
  }
  return btoa(bin);
}

async function porPollinations(
  prompt: string,
  aspecto: string,
  timeoutMs: number,
): Promise<{ ok: boolean; data_url?: string; modelo?: string }> {
  if (timeoutMs < 1_000) return { ok: false };
  const [w, h] = DIMENSOES[aspecto] ?? DIMENSOES["1:1"];
  try {
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
      `?width=${w}&height=${h}&nologo=true&seed=${Math.floor(Math.random() * 1e9)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false };
    const tipo = r.headers.get("content-type") ?? "image/jpeg";
    if (!tipo.startsWith("image/")) return { ok: false };
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length < 1000) return { ok: false };
    return { ok: true, modelo: "pollinations/turbo", data_url: `data:${tipo};base64,${base64De(buf)}` };
  } catch {
    return { ok: false };
  }
}

Deno.serve(async (req) => {
  const inicio = Date.now();
  const restante = () => ORCAMENTO_TOTAL_MS - (Date.now() - inicio);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json(405, { ok: false, error: "metodo nao suportado" });

  // 1) Valida o corpo ANTES da quota (POST vazio = 400 imediato).
  let body: Record<string, unknown> = {};
  try {
    const texto = await req.text();
    if (!texto.trim()) return json(400, { ok: false, error: "prompt obrigatorio" });
    body = JSON.parse(texto);
  } catch {
    return json(400, { ok: false, error: "bad_request" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { ok: false, error: "bad_request" });
  }
  const prompt = String(body.prompt ?? body.p ?? "").trim().slice(0, 1200);
  if (!prompt) return json(400, { ok: false, error: "prompt obrigatorio" });

  // Permissões do dono: logado que bloqueou "imagem" não gera nem pelo
  // botão direto. Anônimo (novato) segue com a quota por IP, como antes.
  // O clique direto conta como a autorização leve do dia para o chat.
  const ident = await resolverIdentidade(req).catch(() => null);
  if (ident && !ident.interno) {
    const donos = [ident.id, ident.authUserId ?? "", ident.contaId ?? ""];
    if (await ferramentaBloqueada(donos, "imagem").catch(() => false)) {
      return json(403, {
        ok: false,
        codigo: "permissao_bloqueada",
        error: "Gerar imagem está bloqueado nas suas Permissões. Libere em Permissões para usar.",
      });
    }
    void registrarAprovacaoLeve(ident.id, "imagem").catch(() => {});
  }

  const nomeModelo = String(body.modelo ?? body.model ?? MODELO_PADRAO);
  const qual = MODELOS[nomeModelo] ?? MODELOS[MODELO_PADRAO];
  const aspectoPedido = String(body.aspect_ratio ?? body.aspecto ?? "1:1");
  const aspecto = aspectoPedido in DIMENSOES ? aspectoPedido : "1:1";
  // "hf"/"huggingface" caem no Pollinations: a etapa HF não existe mais.
  const pedido = String(body.provedor ?? body.provider ?? "auto").toLowerCase();
  const qualidade = String(body.qualidade ?? body.quality ?? "padrao");
  // Prompt enriquecido de verdade (_shared/prompt-imagem.ts via midia-geracao):
  // contagens/cores/fundo/estilo viram reforços; se algo falhar, vai o cru.
  const preparado = prepararPrompt(prompt, { aspecto, qualidade });
  const promptFinal = preparado.final || prompt;

  const responderPollinations = async () => {
    const po = await porPollinations(
      promptFinal,
      aspecto,
      Math.min(TIMEOUT_POLLINATIONS_MS, restante()),
    );
    if (po.ok) {
      return json(200, { ok: true, provedor: "pollinations", modelo: po.modelo, formato: "jpeg", aspecto, atributos: preparado.atributos, data_url: po.data_url });
    }
    return null;
  };

  if (pedido === "pollinations" || pedido === "hf" || pedido === "huggingface") {
    return (await responderPollinations()) ??
      json(502, { ok: false, error: "geracao falhou", provedor: "pollinations" });
  }

  // 2) Quota por IP. Excedida = 429; RPC indisponível = degrada p/ Pollinations.
  const quota = await quotaDeImagem(req);
  if (quota.estado === "excedida") {
    return json(429, { ok: false, error: `limite de ${LIMITE_IMAGENS_HORA} gerações por hora atingido para este IP` });
  }
  if (quota.estado === "indisponivel" || !K) {
    return (await responderPollinations()) ??
      json(503, { ok: false, error: "nenhum provedor de imagem disponivel" });
  }

  // 3) NVIDIA dentro do orçamento; falhou, Pollinations com o que restar.
  let erroNvidia = "";
  try {
    const timeout = Math.min(TIMEOUT_NVIDIA_MS, restante() - 1_000);
    if (timeout < 1_000) throw new Error("sem orcamento para a NVIDIA");
    const r = await fetch(`https://ai.api.nvidia.com/v1/genai/${qual}`, {
      method: "POST",
      headers: { authorization: `Bearer ${K}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(corpoImagemNvidia(qual, promptFinal, { aspecto, qualidade, steps: body.steps })),
      signal: AbortSignal.timeout(timeout),
    });
    const d: any = await r.json().catch(() => null);
    const artefato = d?.artifacts?.[0];
    if (r.ok && artefato?.base64) {
      // Só data_url: imagem_base64 duplicava o payload inteiro na resposta.
      // Quem lia imagem_base64 (só o tamanho, no agente) usa tamanho_base64.
      return json(200, {
        ok: true,
        provedor: "nvidia",
        modelo: qual,
        disponiveis: Object.keys(MODELOS),
        formato: "jpeg",
        seed: artefato.seed ?? null,
        aspecto,
        ...(qual === MODELOS.flux2 ? { dimensoes: dimensoesFlux2(aspecto) } : {}),
        atributos: preparado.atributos,
        tamanho_base64: String(artefato.base64).length,
        data_url: `data:image/jpeg;base64,${artefato.base64}`,
      });
    }
    erroNvidia = `HTTP ${r.status}`;
  } catch (e) {
    erroNvidia = String(e).slice(0, 120);
  }

  return (await responderPollinations()) ??
    json(502, { ok: false, error: "geracao falhou", modelo: qual, detalhe: erroNvidia.slice(0, 220) });
});
