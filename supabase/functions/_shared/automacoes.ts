// Automação executa como o DONO (conta vinculada ou uid do Auth), com
// cota/memória/política dele — nunca como visitante anônimo com anon key.
import { perguntar } from "./chat.ts";
import { contaPorAuthUserId } from "./sessao.ts";

export async function executarPromptAutomacao(
  prompt: string,
  userId: string,
  opts: { timeoutMs?: number; execucaoId?: string } = {},
): Promise<string> {
  if (!userId) throw new Error("automação sem dono: execução recusada");
  const dono = await contaPorAuthUserId(userId).catch(() => null);
  if (dono?.bloqueada) throw new Error("conta do dono da automação está bloqueada");
  const r = await perguntar(prompt, "auto", null, dono?.id ?? null, {
    authUserId: dono ? null : userId,
    sinal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    execucaoId: opts.execucaoId,
  });
  return r.answer.trim() || "Sem resposta do chat";
}
