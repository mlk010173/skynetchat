// conta-excluir — exclusão da PRÓPRIA conta, irreversível.
//
// POST { confirmacao: "EXCLUIR" } com a sessão do usuário:
//   * JWT do Supabase Auth (Authorization: Bearer <jwt>), ou
//   * sessão do login por código (x-session).
//
// Recusas (nada é apagado):
//   * id/e-mail no corpo — a conta é a da sessão, nunca a do cliente;
//   * chamada interna (service role ou x-conta-id) — backend não exclui
//     conta em nome de ninguém;
//   * conta admin (role/tier admin ou e-mail verificado em ADMIN_EMAILS);
//   * confirmação diferente de EXCLUIR;
//   * espelho no Firestore ligado mas impossível de apagar (aborta antes
//     de tocar no banco, para não sobrar espelho órfão).
//
// A remoção em si é a RPC public.excluir_minha_conta (SECURITY DEFINER,
// EXECUTE só service_role): apaga accounts + auth.users (cascatas) e os
// resíduos sem FK (lembretes/CRM/sandbox dono em texto etc.) numa transação.
// verify_jwt=false no config.toml porque a função faz a própria
// autenticação (x-session não é JWT e o OPTIONS do navegador não traz
// Authorization) — igual à função auth.
import { contaDaSessao, jwtInvalidadoParaAuthUser, svc } from "../_shared/sessao.ts";
import { firestoreApagar, firestoreAtivo } from "../_shared/firebase.ts";
import {
  ehChamadaInterna,
  ehContaAdmin,
  validarPedidoExclusao,
} from "../_shared/excluir-conta.ts";
import { liberar, respostaLimite } from "../_shared/limite.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-session",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

type ContaLinha = {
  id: string;
  tier: string | null;
  role: string | null;
  auth_user_id: string | null;
  recovery_email: string | null;
  recovery_email_verified: boolean | null;
  blocked: boolean | null;
};

const COLUNAS_CONTA =
  "id, tier, role, auth_user_id, recovery_email, recovery_email_verified, blocked";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") {
    return json({ ok: false, error: "Método não suportado." }, 405);
  }

  // Interno nunca exclui: nem service role, nem x-conta-id.
  if (
    ehChamadaInterna({
      authorization: req.headers.get("authorization"),
      apikey: req.headers.get("apikey"),
      xContaId: req.headers.get("x-conta-id"),
      chaveServico: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    })
  ) {
    return json(
      { ok: false, error: "Exclusão de conta só pela sessão do próprio usuário." },
      403,
    );
  }

  let corpo: unknown;
  try {
    corpo = await req.json();
  } catch {
    return json({ ok: false, error: "Corpo inválido." }, 400);
  }
  const pedido = validarPedidoExclusao(corpo);
  if (!pedido.ok) return json({ ok: false, error: pedido.erro }, pedido.status);

  const db = svc();
  let conta: ContaLinha | null = null;
  let authUserId: string | null = null;
  let emailVerificado: string | null = null;

  // 1) Sessão do login por código (x-session ou Bearer opaco de 64 hex).
  const daSessao = await contaDaSessao(req).catch(() => null);
  if (daSessao?.id) {
    const { data } = await db
      .from("accounts").select(COLUNAS_CONTA).eq("id", daSessao.id).maybeSingle();
    conta = (data as ContaLinha | null) ?? null;
    if (!conta || conta.blocked) {
      return json({ ok: false, error: "Sessão inválida. Entre de novo." }, 401);
    }
    authUserId = conta.auth_user_id;
    if (conta.recovery_email_verified) emailVerificado = conta.recovery_email;
  } else {
    // 2) JWT do Supabase Auth.
    const auth = (req.headers.get("authorization") ?? "").trim();
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token.split(".").length !== 3) {
      return json({ ok: false, error: "Entre na sua conta para excluí-la." }, 401);
    }
    const { data, error } = await db.auth.getUser(token);
    const user = data?.user;
    if (error || !user?.id) {
      return json({ ok: false, error: "Sessão inválida. Entre de novo." }, 401);
    }
    // Item 4: JWT pré-rotação de código não exclui conta nenhuma.
    if (await jwtInvalidadoParaAuthUser(token, user.id)) {
      return json({ ok: false, error: "Sessão inválida. Entre de novo." }, 401);
    }
    authUserId = user.id;
    if ((user as { email_confirmed_at?: string | null }).email_confirmed_at) {
      emailVerificado = user.email ?? null;
    }
    const { data: linha } = await db
      .from("accounts").select(COLUNAS_CONTA).eq("auth_user_id", user.id).maybeSingle();
    conta = (linha as ContaLinha | null) ?? null;
    if (conta?.blocked) {
      return json({ ok: false, error: "Conta bloqueada." }, 403);
    }
    if (!emailVerificado && conta?.recovery_email_verified) {
      emailVerificado = conta.recovery_email;
    }
  }

  const emailsAdmin = (Deno.env.get("ADMIN_EMAILS") ?? "")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (
    ehContaAdmin({
      role: conta?.role,
      tier: conta?.tier,
      emailVerificado,
      emailsAdmin,
    })
  ) {
    return json(
      {
        ok: false,
        error:
          "Conta admin não pode ser excluída por aqui, para o projeto não ficar sem dono.",
      },
      403,
    );
  }

  // Trava de abuso por identidade (falha fechada, como o login).
  const chaveLimite = `excluir-conta:${conta?.id ?? authUserId}`;
  if (!(await liberar(chaveLimite, 5, "hour"))) return respostaLimite(CORS);

  // Espelho no Firestore: apaga antes, ou aborta sem tocar no banco.
  if (conta?.id && firestoreAtivo()) {
    const apagou = await firestoreApagar("accounts", conta.id);
    if (!apagou) {
      return json(
        {
          ok: false,
          error:
            "Não consegui remover o espelho da conta agora, então nada foi excluído. Tente de novo em instantes.",
        },
        502,
      );
    }
  }

  const { data, error } = await db.rpc("excluir_minha_conta", {
    p_account_id: conta?.id ?? null,
    p_auth_user_id: authUserId,
  });
  if (error) {
    // Sem e-mail/ids no log: só o código do Postgres.
    console.error("[conta-excluir] RPC falhou", { code: error.code ?? null });
    const status = error.code === "42501" ? 403 : 500;
    return json(
      { ok: false, error: "Não consegui excluir a conta agora. Nada foi apagado." },
      status,
    );
  }

  return json({
    ok: true,
    excluido: true,
    residuos: (data as { residuos?: unknown } | null)?.residuos ?? {},
  });
});
