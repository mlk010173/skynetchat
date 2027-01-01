// video — geração de vídeo texto->vídeo pelo nosso backend (NVIDIA Cosmos3 Nano).
//
// Contrato documentado no catálogo público (build.nvidia.com/nvidia/cosmos3-nano):
//   POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano
//   { model_mode: "text2video", prompt, resolution, num_frames, fps,
//     num_inference_steps, negative_prompt? }  ->  { b64_video } (MP4 base64)
//
// HONESTIDADE: há relatos públicos (fórum de desenvolvedores da NVIDIA) de
// contas em que esse endpoint responde 404 "page not found" mesmo com chave
// válida, porque o modelo não está provisionado para a conta. Aqui isso vira
// erro claro 503 `endpoint_nao_provisionado` — nunca sucesso fingido, nunca
// vídeo de outro provedor disfarçado. Sem chave/quota confirmada também não
// chama a NVIDIA (vídeo é caro; não há fallback grátis como na imagem).
//
// Orçamento: 110s no total (geração de vídeo é lenta). Corpo validado ANTES
// da quota: POST vazio/sem prompt = 400 imediato. Quota: 2/hora por IP,
// reusando a RPC consume_image_quota com chave prefixada "video:" (contador
// separado do de imagem, sem migration nova).
import { createClient } from "npm:@supabase/supabase-js@2";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { resolverIdentidade } from "../_shared/identidade.ts";
import { ferramentaBloqueada } from "../_shared/permissoes.ts";
import {
  classificarErroVideo,
  corpoVideoCosmos,
  MODELO_VIDEO,
  prepararPrompt,
  URL_VIDEO_NVIDIA,
  validarVideoBase64,
} from "../_shared/midia-geracao.ts";

const K = Deno.env.get("OPENAI_API_KEY") ?? "";
const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const admin = SUPA_URL && SERVICE_ROLE
  ? createClient(SUPA_URL, SERVICE_ROLE, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;
const LIMITE_VIDEOS_HORA = 2;

const ORCAMENTO_TOTAL_MS = 110_000;
const TIMEOUT_QUOTA_MS = 5_000;

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info, x-session",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (c: number, b: unknown) =>
  new Response(JSON.stringify(b), { status: c, headers: { ...cors, "content-type": "application/json" } });

type Quota = { estado: "ok" } | { estado: "excedida" } | { estado: "indisponivel" };

async function quotaDeVideo(req: Request): Promise<Quota> {
  if (!admin) return { estado: "indisponivel" };
  const rawIp = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ??
    req.headers.get("x-forwarded-for") ?? "desconhecido";
  const ip = rawIp.split(",")[0].trim().slice(0, 120) || "desconhecido";
  try {
    const { data, error } = await admin
      .rpc("consume_image_quota", { p_ip: `video:${ip}`, p_limit: LIMITE_VIDEOS_HORA })
      .abortSignal(AbortSignal.timeout(TIMEOUT_QUOTA_MS));
    if (error) return { estado: "indisponivel" };
    return data === true ? { estado: "ok" } : { estado: "excedida" };
  } catch {
    return { estado: "indisponivel" };
  }
}

Deno.serve(async (req) => {
  const inicio = Date.now();
  const restante = () => ORCAMENTO_TOTAL_MS - (Date.now() - inicio);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json(405, { ok: false, error: "metodo nao suportado" });
  // Manutenção antes de corpo/quota/provedor: 503+Retry-After.
  const bloqueioManut = await guardManutencao(req, { cors });
  if (bloqueioManut) return bloqueioManut;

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

  // Vídeo é geração cara: exige login (antes qualquer anônimo gastava a
  // quota/chave, só limitado por IP) e respeita "bloqueado" do dono.
  const ident = await resolverIdentidade(req).catch(() => null);
  if (!ident) return json(401, { ok: false, codigo: "login_necessario", error: "Entre na sua conta para gerar vídeo." });
  if (!(ident.interno && !ident.contaId)) {
    const donos = [ident.id, ident.contaId ?? "", ident.authUserId ?? ""].filter(Boolean);
    if (await ferramentaBloqueada(donos, "video").catch(() => true)) {
      return json(403, { ok: false, codigo: "permissao_bloqueada", error: "Gerar vídeo está bloqueado nas suas Permissões." });
    }
  }

  const aspectoPedido = String(body.aspect_ratio ?? body.aspecto ?? "16:9");
  const aspecto = ["1:1", "16:9", "9:16", "4:3", "3:4"].includes(aspectoPedido) ? aspectoPedido : "16:9";
  const preparado = prepararPrompt(prompt, { aspecto, qualidade: String(body.qualidade ?? "padrao") });
  const promptFinal = preparado.final || prompt;

  // 2) Sem chave NVIDIA não há o que tentar — e não fingimos que há.
  if (!K) {
    return json(503, {
      ok: false,
      codigo: "sem_chave",
      error: "Vídeo indisponível: a chave NVIDIA (OPENAI_API_KEY) não está configurada no servidor.",
      modelo: MODELO_VIDEO,
    });
  }

  // 3) Quota por IP. Excedida = 429; RPC indisponível = 503 (sem fallback
  // grátis, não chamamos a NVIDIA sem quota confirmada).
  const quota = await quotaDeVideo(req);
  if (quota.estado === "excedida") {
    return json(429, { ok: false, error: `limite de ${LIMITE_VIDEOS_HORA} vídeos por hora atingido para este IP` });
  }
  if (quota.estado === "indisponivel") {
    return json(503, {
      ok: false,
      codigo: "quota_indisponivel",
      error: "Vídeo indisponível agora: não foi possível confirmar a quota de geração.",
      modelo: MODELO_VIDEO,
    });
  }

  // 4) NVIDIA Cosmos3 Nano dentro do orçamento.
  const payload = corpoVideoCosmos(promptFinal, {
    aspecto,
    resolucao: String(body.resolucao ?? body.resolution ?? "480"),
    frames: body.frames ?? body.num_frames,
    fps: body.fps,
    steps: body.steps ?? body.num_inference_steps,
    negativo: preparado.negativo,
  });
  try {
    const timeout = restante() - 1_000;
    if (timeout < 5_000) throw new Error("sem orcamento para a NVIDIA");
    const r = await fetch(URL_VIDEO_NVIDIA, {
      method: "POST",
      headers: { authorization: `Bearer ${K}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    const texto = await r.text().catch(() => "");
    let d: any = null;
    try { d = JSON.parse(texto); } catch { /* 404 do gateway vem em texto puro */ }
    // b64 longo não basta: só é vídeo se for MP4 de verdade (caixa ftyp)
    if (r.ok && validarVideoBase64(d?.b64_video)) {
      return json(200, {
        ok: true,
        provedor: "nvidia",
        modelo: MODELO_VIDEO,
        formato: "mp4",
        aspecto,
        resolucao: payload.resolution,
        atributos: preparado.atributos,
        tamanho_base64: d.b64_video.length,
        data_url: `data:video/mp4;base64,${d.b64_video}`,
      });
    }
    if (r.ok) {
      // 200 sem vídeo não é sucesso: reporta como falha do provedor.
      return json(502, {
        ok: false,
        codigo: "resposta_sem_video",
        error: "A NVIDIA respondeu sem vídeo válido (b64_video ausente ou não é MP4). Nenhum vídeo foi gerado.",
        modelo: MODELO_VIDEO,
      });
    }
    const erro = classificarErroVideo(r.status);
    const retryAfter = r.headers.get("retry-after");
    return json(erro.status, {
      ok: false,
      codigo: erro.codigo,
      error: erro.mensagem,
      modelo: MODELO_VIDEO,
      detalhe: `HTTP ${r.status}`,
      ...(retryAfter ? { retry_after: retryAfter.slice(0, 30) } : {}),
    });
  } catch (e) {
    const estourou = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return json(estourou ? 504 : 502, {
      ok: false,
      codigo: estourou ? "timeout" : "falha_rede",
      error: estourou
        ? "A geração de vídeo passou do tempo limite. Tente um prompt mais simples ou de novo em instantes."
        : "Falha de rede ao chamar a NVIDIA para gerar o vídeo. Nenhum vídeo foi gerado.",
      modelo: MODELO_VIDEO,
    });
  }
});
