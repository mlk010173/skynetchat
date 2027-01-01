// identidade — quem está chamando a função, num lugar só.
//
// Aceita, nesta ordem:
//   1. chamada interna (Authorization = service role exata, padrão do chat);
//      com x-conta-id, a identidade é a daquela conta (tier/role dela valem);
//   2. sessão do login por código (x-session ou Bearer opaco de 64 hex),
//      via contaDaSessao de _shared/sessao.ts;
//   3. JWT do Supabase Auth (Authorization: Bearer <jwt>), com tier/role
//      resolvidos na tabela accounts quando a conta existe.
// Sem nenhuma das três (ou com token inválido/expirado), devolve null e a
// função chamadora responde 401. A chave anon NÃO autentica ninguém aqui:
// auth.getUser a recusa, como deve ser.
import { contaDaSessao, contaPorAuthUserId, jwtAceitoParaConta, svc } from "./sessao.ts";
import { planoEfetivo, podeAvancado, roleEfetiva } from "./plano.ts";
// Identidade única p/ dono de memória/atividade/uso: núcleo puro em
// identidade-unica.ts (JWT de A + x-session de B nunca misturam; o JWT só
// acompanha a conta com vínculo comprovado em accounts.auth_user_id).
export { donoUnicoMemoria, type DonoUnico } from "./identidade-unica.ts";

export type Identidade = {
  /** Id estável para chavear dados do dono (conta, ou uid do Auth). */
  id: string;
  contaId: string | null;
  authUserId: string | null;
  email: string | null;
  /** Só true se o e-mail foi confirmado (Auth) ou verificado na conta. */
  emailVerificado: boolean;
  tier: string;
  role: string;
  admin: boolean;
  /** PRO de verdade: tier pro/admin ou role admin. */
  pro: boolean;
  /** Computador/Codex liberados: PRO/admin ou role dev/admin/owner/dono. */
  avancado: boolean;
  interno: boolean;
};

/** CORS consistente das funções autenticadas (inclui x-session). */
export const corsAutenticado = (metodos: string): Record<string, string> => ({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-session",
  "Access-Control-Allow-Methods": metodos,
});

const montar = (p: Partial<Identidade> & { id: string }): Identidade => {
  const tier = p.tier ?? "free";
  const role = p.role ?? "user";
  const admin = role === "admin" || tier === "admin" || p.interno === true && !p.contaId;
  return {
    contaId: null,
    authUserId: null,
    email: null,
    emailVerificado: false,
    interno: false,
    ...p,
    tier,
    role,
    admin,
    pro: admin || tier === "pro",
    avancado: podeAvancado({ tier, role, admin }),
  };
};

/** Não deixa uma consulta de identidade pendurar a função inteira. */
async function comTimeout<T>(p: PromiseLike<T>, ms = 8_000): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function resolverIdentidade(req: Request): Promise<Identidade | null> {
  const auth = (req.headers.get("authorization") ?? "").trim();

  // 1) chamada interna: só vale com a chave de serviço exata (padrão do chat).
  const chaveServico = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (chaveServico.length > 20 && auth === `Bearer ${chaveServico}`) {
    const contaId = (req.headers.get("x-conta-id") ?? "").trim();
    if (contaId) {
      const { data: c } = await comTimeout(
        svc().from("accounts")
          .select("id, tier, role, recovery_email, recovery_email_verified, blocked")
          .eq("id", contaId).maybeSingle(),
      ) ?? { data: null };
      if (c && !(c as any).blocked) {
        return montar({
          id: String((c as any).id),
          contaId: String((c as any).id),
          email: (c as any).recovery_email ?? null,
          emailVerificado: (c as any).recovery_email_verified === true,
          tier: (c as any).tier ?? "free",
          role: (c as any).role ?? "user",
          interno: true,
        });
      }
      return null; // conta indicada não existe/bloqueada: não inventa identidade
    }
    return montar({ id: "interno", tier: "admin", role: "admin", interno: true });
  }

  // 2) sessão do login por código (x-session).
  const conta = await comTimeout(contaDaSessao(req));
  if (conta) {
    // recovery_email só conta como identidade se estiver verificado.
    const { data: extra } = await comTimeout(
      svc().from("accounts")
        .select("recovery_email_verified, auth_user_id")
        .eq("id", conta.id).maybeSingle(),
    ) ?? { data: null };
    return montar({
      id: conta.id,
      contaId: conta.id,
      authUserId: (extra as any)?.auth_user_id ?? null,
      email: conta.recovery_email ?? null,
      emailVerificado: (extra as any)?.recovery_email_verified === true,
      tier: conta.tier ?? "free",
      role: conta.role ?? "user",
    });
  }

  // 3) JWT do Supabase Auth.
  if (!auth.startsWith("Bearer ") || auth.length < 30) return null;
  const token = auth.slice(7).trim();
  if (token.split(".").length !== 3) return null; // opaco inválido já caiu acima
  const resultado = await comTimeout(svc().auth.getUser(token));
  const user = resultado?.data?.user;
  if (!user?.id) return null;
  // Lookup da conta falhou/timeout NÃO vira "sem conta free": sem saber
  // blocked/sessions_invalidated_at, a identidade é recusada (fail-closed).
  const busca = await comTimeout(
    contaPorAuthUserId(user.id).then(
      (dono) => ({ ok: true as const, dono }),
      () => ({ ok: false as const, dono: null }),
    ),
  );
  if (!busca?.ok) return null;
  const dono = busca.dono;
  if (dono?.bloqueada) return null;
  // Item 4: JWT emitido antes da rotação de código não autentica mais.
  if (dono && !jwtAceitoParaConta(token, dono.sessionsInvalidatedAt)) return null;
  return montar({
    id: dono?.id ?? user.id,
    contaId: dono?.id ?? null,
    authUserId: user.id,
    email: user.email ?? null,
    emailVerificado: Boolean((user as any).email_confirmed_at),
    tier: dono?.tier ?? "free",
    // app_metadata é gravável só pelo servidor: dev/admin ali vale aqui
    // também (antes só o chat honrava e computer/sandbox recusavam o dev).
    role: roleEfetiva(dono?.role, (user as any).app_metadata?.role),
  });
}

/** Lista ADMIN_EMAILS (separada por vírgula), normalizada. */
export const emailsAdmin = (): string[] =>
  (Deno.env.get("ADMIN_EMAILS") ?? "")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

/**
 * A identidade pode agir como dona/admin? Vale role/tier admin, chamada
 * interna sem conta, ou e-mail VERIFICADO presente em ADMIN_EMAILS.
 * Sem ADMIN_EMAILS configurado e sem conta admin, ninguém passa (fail-closed).
 */
export function ehAdmin(ident: Identidade): boolean {
  if (ident.admin) return true;
  if (!ident.email || !ident.emailVerificado) return false;
  return emailsAdmin().includes(ident.email.trim().toLowerCase());
}

/** Comparação de segredo sem vazar pelo tempo de resposta. */
export function segredoConfere(recebido: string, esperado: string): boolean {
  if (!esperado || recebido.length !== esperado.length) return false;
  let dif = 0;
  for (let i = 0; i < esperado.length; i++) {
    dif |= recebido.charCodeAt(i) ^ esperado.charCodeAt(i);
  }
  return dif === 0;
}

/**
 * Portão Computador/Codex: avancado (PRO/dev/admin) ou admin por e-mail
 * verificado em ADMIN_EMAILS. Free/user/anon nunca passa.
 */
export function acessoAvancado(ident: Identidade): boolean {
  return ident.avancado || ehAdmin(ident);
}

/**
 * Headers de plano para o servidor do Render. Admin por e-mail verificado
 * vai como tier/role admin: sem isto a edge liberava o ADM e o Render
 * recusava com 403 porque a conta é free/user.
 */
export function planoHeaders(ident: Identidade): { tier: string; role: string } {
  return planoEfetivo({ tier: ident.tier, role: ident.role, admin: ehAdmin(ident) });
}
