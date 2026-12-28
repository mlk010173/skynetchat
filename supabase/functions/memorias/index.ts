// memorias — memórias de longo prazo do dono (tabela agent_memory).
// Aceita sessão x-session (login por código) além do JWT do Supabase,
// no mesmo padrão de conversations/chat. Cada identidade só enxerga as
// próprias memórias: agent_memory.email guarda conta/uid/e-mail conforme
// quem gravou, então o filtro cobre id da conta, uid do Auth, user_id e
// e-mail — este último só quando verificado (e-mail não verificado não
// prova posse das memórias gravadas sob ele).
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const CORS_HEADERS = {
  ...corsAutenticado("GET, POST, DELETE, OPTIONS"),
  "Content-Type": "application/json",
};

const jsonRes = (status: number, data: any) =>
  new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS,
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  const ident = await resolverIdentidade(req);
  if (!ident) {
    return jsonRes(401, { ok: false, error: "Sessão inválida ou expirada" });
  }

  const svc = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: any = {};
  if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  }

  const url = new URL(req.url);
  const action = body.action || url.searchParams.get("action") || "list";
  const id = body.id || url.searchParams.get("id");

  // Valores que identificam o dono nesta tabela, sem caracteres que
  // quebrariam a sintaxe do .or() do PostgREST.
  const limpo = (v: string) => v.replace(/[,()]/g, "").trim();
  const chaves = new Set<string>();
  for (const v of [ident.id, ident.contaId, ident.authUserId]) {
    if (v && limpo(v)) chaves.add(limpo(v));
  }
  if (ident.email && ident.emailVerificado && limpo(ident.email)) {
    chaves.add(limpo(ident.email));
  }
  const applyUserFilter = (query: any) => {
    const partes = [...chaves].map((c) => `email.eq.${c}`);
    if (ident.authUserId) partes.push(`user_id.eq.${limpo(ident.authUserId)}`);
    return partes.length ? query.or(partes.join(",")) : query.eq("email", "__sem-identidade__");
  };

  try {
    if (action === "list") {
      let query = svc
        .from("agent_memory")
        .select("id, texto, criado_em, email")
        .order("criado_em", { ascending: false })
        .limit(20);

      query = applyUserFilter(query);

      const { data, error } = await query;
      if (error) {
        return jsonRes(500, { ok: false, error: error.message });
      }

      const memorias = ((data || []) as any[]).map((m: any) => ({
        id: m.id,
        texto: m.texto,
        criado_em: m.criado_em,
        score: m.score ?? null,
      }));

      return jsonRes(200, { ok: true, memorias, data: memorias });
    }

    if (action === "read") {
      if (!id) {
        return jsonRes(400, { ok: false, error: "ID da memória é obrigatório" });
      }

      let query = svc
        .from("agent_memory")
        .select("id, texto, criado_em, email")
        .eq("id", id);

      query = applyUserFilter(query);

      const { data, error } = await query.maybeSingle();
      if (error) {
        return jsonRes(500, { ok: false, error: error.message });
      }

      if (!data) {
        return jsonRes(404, { ok: false, error: "Memória não encontrada ou sem acesso" });
      }

      const memoria = {
        id: data.id,
        texto: data.texto,
        criado_em: data.criado_em,
        score: (data as any).score ?? null,
      };

      return jsonRes(200, { ok: true, memoria, texto: data.texto, id: data.id, criado_em: data.criado_em });
    }

    if (action === "delete") {
      if (!id) {
        return jsonRes(400, { ok: false, error: "ID da memória é obrigatório" });
      }

      let query = svc
        .from("agent_memory")
        .delete()
        .eq("id", id);

      query = applyUserFilter(query);

      const { data, error } = await query.select();
      if (error) {
        return jsonRes(500, { ok: false, error: error.message });
      }

      if (!data || data.length === 0) {
        return jsonRes(404, { ok: false, error: "Memória não encontrada ou não pertence ao usuário" });
      }

      return jsonRes(200, { ok: true, deleted: true, id });
    }

    return jsonRes(400, { ok: false, error: `Ação não suportada: ${action}` });
  } catch (err: any) {
    return jsonRes(500, { ok: false, error: err.message || "Erro interno na edge function" });
  }
});
