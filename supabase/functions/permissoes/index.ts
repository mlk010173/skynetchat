// Permissões das ferramentas do SKYNET (o que roda direto, o que pede autorização).
// GET  /permissoes                      -> lista ferramentas, políticas e pedidos pendentes
// POST /permissoes?action=politica      -> { ferramenta, politica } grava a escolha do usuário
// POST /permissoes?action=decidir       -> { id, autorizar } autoriza ou nega um pedido
// POST /permissoes?action=reset         -> volta tudo ao padrão
import { contaDaSessao, contaPorAuthUserId, jwtInvalidadoParaAuthUser, svc } from "../_shared/sessao.ts";
import { decidir, matrizDoModo, modoDaConta, painel, PADROES } from "../_shared/permissoes.ts";
import { escolhaPermitida } from "../_shared/politica.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { guardManutencao } from "../_shared/manutencao-guard.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-api-key, x-session, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const db = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

const POLITICAS = new Set(["livre", "leve", "critico", "bloqueado"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const bloqueioManut = await guardManutencao(req, { cors: CORS, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;

  // identidade: sessão do login por código (x-session) ou JWT do Supabase Auth
  const conta = await contaDaSessao(req);
  let dono = conta?.id ?? "";
  if (!dono) {
    const auth = (req.headers.get("Authorization") ?? "").trim();
    if (auth.startsWith("Bearer ") && auth.length > 30) {
      const { data } = await svc().auth.getUser(auth.slice(7));
      dono = data?.user?.id ?? "";
      // Item 4: JWT pré-rotação de código não é mais sessão.
      if (dono && await jwtInvalidadoParaAuthUser(auth.slice(7).trim(), dono)) dono = "";
    }
  }
  if (!dono) return json({ ok: false, error: "Entre na sua conta para ver as permissões." }, 401);

  const acao = new URL(req.url).searchParams.get("action") ?? "listar";

  if (req.method === "GET" || acao === "listar") {
    const dados = await painel(dono);
    // matriz honesta do modo atual (backend manda; a página só exibe)
    let tier = conta?.tier ?? "free";
    let role = conta?.role ?? "user";
    if (!conta) {
      const donoConta = await contaPorAuthUserId(dono).catch(() => null);
      if (donoConta) {
        tier = donoConta.role === "admin" ? "admin" : donoConta.tier;
        role = donoConta.role ?? "user";
      }
    }
    const papel = ["admin", "dev", "owner", "dono"].includes(role) ? "dev" : "user";
    const matriz = matrizDoModo(modoDaConta({ logado: true, papel, tier, role }));
    return json({ ok: true, conta: conta?.nickname ?? null, tier, papel, matriz, ...dados });
  }

  if (req.method !== "POST") return json({ ok: false, error: "Método não suportado." }, 405);
  const corpo = await req.json().catch(() => ({} as Record<string, unknown>));

  if (acao === "politica") {
    const ferramenta = String(corpo.ferramenta ?? "").trim();
    const politica = String(corpo.politica ?? "").trim();
    if (!ferramenta || !POLITICAS.has(politica)) {
      return json({ ok: false, error: "Informe 'ferramenta' e 'politica' (livre, leve, critico ou bloqueado)." }, 400);
    }
    // piso: terminal/sandbox/deploy/mcp/devtool não descem de "critico"
    // (nem infra de "leve") — desligar o cartão não é uma escolha da conta.
    const escolha = escolhaPermitida(ferramenta, politica);
    if (!escolha.ok) return json({ ok: false, error: escolha.erro, codigo: "politica_abaixo_do_piso" }, 400);
    const { error } = await db().from("acc_permissoes").upsert({
      dono,
      ferramenta,
      politica,
      aprovado_em: null, // escolher "leve" no painel não é a autorização do dia
      atualizado_em: new Date().toISOString(),
    }, { onConflict: "dono,ferramenta" });
    if (error) return json({ ok: false, error: "Não consegui salvar a política." }, 500);
    return json({ ok: true, ferramenta, politica, padrao: PADROES[ferramenta] ?? "livre" });
  }

  if (acao === "decidir") {
    const id = String(corpo.id ?? "").trim();
    if (!id) return json({ ok: false, error: "Faltou o id do pedido." }, 400);
    // autorizar precisa ser booleano explícito: omitir não autoriza
    if (typeof corpo.autorizar !== "boolean") {
      return json({ ok: false, error: "Informe 'autorizar' (true ou false)." }, 400);
    }
    const r = await decidir(dono, id, corpo.autorizar);
    return json(r, r.ok ? 200 : 404);
  }

  if (acao === "reset") {
    const { error } = await db().from("acc_permissoes").delete().eq("dono", dono);
    if (error) return json({ ok: false, error: "Não consegui restaurar." }, 500);
    return json({ ok: true, restaurado: true });
  }

  return json({ ok: false, error: "Ação desconhecida." }, 404);
});
