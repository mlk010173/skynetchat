// identidade-unica — núcleo PURO da identidade única (sem Deno/npm/rede,
// testável no Node). _shared/identidade.ts re-exporta daqui.
//
// Problema que isto fecha (P0 memória, 2027-01-01): um pedido pode trazer
// JWT do Supabase Auth de A E x-session (login por código) de B ao mesmo
// tempo. O chat guardava o uid do JWT (authUserIdObs=A) e depois
// sobrescrevia userId/contaId com a conta da sessão (B) sem limpar o A:
// a leitura de memoria_itens injetava memória de A na sessão de B e a
// gravação criava linha user_id=A + account_id=B (vínculo cruzado
// permanente entre dois donos).
//
// Regra (mesma precedência de resolverIdentidade): havendo conta da
// sessão/interna, ELA é a identidade; o uid do JWT só sobrevive se houver
// vínculo comprovado (accounts.auth_user_id aponta para essa mesma conta,
// ou seja, contaDoJwtId === contaId). Sem vínculo, o JWT é descartado
// por completo para fins de dono de memória/atividade/uso — nunca mistura.

export type DonoUnico = {
  /** uid do Auth que pode acompanhar a conta (vinculado) ou dono JWT solo. */
  authUserId: string | null;
  contaId: string | null;
  /** Donos para filtrar/gravar: no máximo os dois ids do MESMO dono. */
  donos: string[];
  /** True quando um JWT de outro dono foi descartado (log/observabilidade). */
  jwtDescartado: boolean;
};

const limpo = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s : null;
};

export function donoUnicoMemoria(entrada: {
  /** uid vindo do JWT validado (auth.getUser), ou null. */
  jwtAuthUserId?: string | null;
  /** Conta da x-session ou da chamada interna (x-conta-id), ou null. */
  contaId?: string | null;
  /** accounts.id vinculada ao JWT (accounts.auth_user_id = jwt), ou null. */
  contaDoJwtId?: string | null;
}): DonoUnico {
  const jwt = limpo(entrada.jwtAuthUserId);
  const conta = limpo(entrada.contaId);
  const contaDoJwt = limpo(entrada.contaDoJwtId);

  if (conta) {
    // Sessão/interna manda. JWT só fica se for comprovadamente da conta.
    const vinculado = Boolean(jwt && contaDoJwt && contaDoJwt === conta);
    const authUserId = vinculado ? jwt : null;
    return {
      authUserId,
      contaId: conta,
      donos: [authUserId, conta].filter(Boolean) as string[],
      jwtDescartado: Boolean(jwt && !vinculado),
    };
  }

  // Sem conta de sessão: dono é o JWT (conta vinculada, se houver, é do
  // mesmo dono e pode acompanhar — leitura/gravação unificadas).
  return {
    authUserId: jwt,
    contaId: jwt ? contaDoJwt : null,
    donos: [jwt, jwt ? contaDoJwt : null].filter(Boolean) as string[],
    jwtDescartado: false,
  };
}
