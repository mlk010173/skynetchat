/** Funções puras de autenticação (testáveis sem tocar no Supabase). */

/** Traduz os erros do Supabase Auth para português. */
export function traduzirErro(error) {
  const msg = String(error?.message || "").toLowerCase();
  if (msg.includes("invalid login credentials")) return "E-mail ou senha incorretos.";
  if (msg.includes("email not confirmed")) return "Confirme seu e-mail antes de entrar. Verifique a caixa de entrada.";
  if (msg.includes("user already registered")) return "Este e-mail já tem conta. Use a recuperação de senha se esqueceu.";
  if (msg.includes("password should be at least")) return "A senha é curta demais. Use no mínimo 8 caracteres.";
  if (msg.includes("weak") || msg.includes("pwned")) return "Essa senha apareceu em vazamentos públicos. Escolha outra.";
  if (msg.includes("unable to validate email") || msg.includes("invalid email")) return "E-mail inválido.";
  if (msg.includes("email rate limit") || msg.includes("over email send")) return "Muitos e-mails em pouco tempo. Tente de novo em alguns minutos.";
  if (msg.includes("for security purposes")) return "Aguarde alguns segundos antes de tentar novamente.";
  if (msg.includes("signup is disabled")) return "Cadastro por e-mail desativado no momento.";
  if (msg.includes("failed to fetch") || msg.includes("network")) return "Sem conexão com o servidor. Verifique sua internet.";
  return error?.message || "Não foi possível concluir. Tente de novo.";
}

/** Força da senha em 4 níveis; mínimo aceito pela interface. */
export function forcaDaSenha(senha = "") {
  const cheios = [
    senha.length >= 8,
    /[a-z]/.test(senha) && /[A-Z]/.test(senha),
    /\d/.test(senha),
    /[^A-Za-z0-9]/.test(senha),
  ];
  return { pontos: cheios.filter(Boolean).length, minimo: senha.length >= 8 };
}

/** Para onde voltar depois do login (só caminhos internos). */
export function destinoSeguro(from, padrao = "/") {
  if (typeof from !== "string" || !from.startsWith("/") || from.startsWith("//")) return padrao;
  return from;
}

/* ------------------------------------------------------------------ *
 * Contrato de codeAuth/contaAuth (lib.js) — NUNCA rejeita.
 * Toda chamada resolve um objeto:
 *   sucesso: { ok:true, ...campos do backend }
 *   falha:   { ok:false, error:"mensagem amigável em pt-BR",
 *              codigoErro?:"código cru do backend (só p/ diagnóstico)",
 *              correlation_id?, status? }
 * Timeout/queda de rede/resposta inválida viram { ok:false, error }.
 * Quem chama ainda usa try/catch/finally (defesa em profundidade) e
 * restaura o botão no finally — nada de "GERANDO…" eterno.
 * ------------------------------------------------------------------ */

const ERROS_AUTH_CONHECIDOS = {
  user_create: "Não foi possível criar a conta agora. Tente novamente em instantes.",
  code_store: "Não foi possível guardar seu código agora. Tente novamente em instantes.",
  code_collision: "Não foi possível gerar um código único agora. Tente novamente.",
  bad_request: "Pedido inválido. Recarregue a página e tente de novo.",
  recovery_not_configured: "A recuperação segura ainda não está configurada. Seu código atual não foi alterado.",
  unauthorized: "Sua sessão expirou. Entre novamente para continuar.",
  "sem sessao": "Sua sessão expirou. Entre novamente para continuar.",
  "sessao invalida": "Sua sessão expirou. Entre novamente para continuar.",
  "sem codigo": "Não encontramos um código para esta conta.",
  "codigo invalido": "Código inválido. Confira os dígitos e tente de novo.",
  "email invalido": "E-mail inválido. Confira o endereço digitado.",
  "falha ao salvar": "Não foi possível salvar agora. Tente novamente.",
  "acao desconhecida": "Algo deu errado. Recarregue a página e tente de novo.",
};

/** Extrai o id de correlação (vários nomes possíveis) de forma segura. */
export function correlationIdDe(dados) {
  const bruto = dados?.correlation_id ?? dados?.correlationId ?? dados?.correlacao_id ?? dados?.request_id;
  if (bruto == null) return null;
  const limpo = String(bruto).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return limpo || null;
}

function pareceCodigoCru(texto) {
  // snake_case / kebab / token único em inglês: nunca mostrar ao usuário
  return /^[a-z][a-z0-9]*([_-][a-z0-9]+)+$/.test(texto) || /^[a-z]+$/.test(texto);
}

/** Mensagem amigável a partir da resposta de erro do backend (sem código cru). */
export function mensagemErroAuth(dados, fallback = "Não foi possível concluir agora. Tente novamente.") {
  const cru = typeof dados?.error === "string" ? dados.error.trim() : "";
  const chave = cru.toLowerCase();
  let msg = ERROS_AUTH_CONHECIDOS[chave] ?? null;
  if (!msg && /muitas tentativas|rate.?limit|too many/i.test(cru)) {
    msg = "Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente de novo.";
  }
  if (!msg && /verifica|turnstile|captcha/i.test(cru)) {
    msg = "Verificação de segurança falhou. Recarregue a página e tente de novo.";
  }
  if (!msg) {
    const doServidor = typeof dados?.message === "string" ? dados.message.trim() : "";
    if (doServidor && !pareceCodigoCru(doServidor)) msg = doServidor;
    else if (cru && !pareceCodigoCru(cru)) msg = cru; // frase humana do backend (pt-BR)
    else msg = fallback;
  }
  const cid = correlationIdDe(dados);
  return cid ? `${msg} (código de suporte: ${cid})` : msg;
}

/** Mensagem amigável para exceção de rede/timeout (fetch que rejeitou). */
export function mensagemErroRede(erro) {
  const nome = String(erro?.name ?? "");
  const msg = String(erro?.message ?? "").toLowerCase();
  if (nome === "TimeoutError" || msg.includes("tempo esgotado") || msg.includes("timeout")) {
    return "A conexão demorou demais e a solicitação foi cancelada. Verifique sua internet e tente de novo.";
  }
  if (nome === "AbortError") return "A solicitação foi cancelada. Tente de novo.";
  return "Sem conexão com o servidor. Verifique sua internet e tente de novo.";
}

/** Normaliza qualquer resposta do backend para o contrato acima. */
export function normalizarRespostaAuth(dados, { status = null, fallback } = {}) {
  if (!dados || typeof dados !== "object" || Array.isArray(dados)) {
    return { ok: false, error: "Resposta inesperada do servidor. Tente novamente.", ...(status ? { status } : {}) };
  }
  const ok = dados.ok === true || (dados.ok === undefined && !dados.error && (status == null || status < 400));
  if (ok) return { ...dados, ok: true };
  const cid = correlationIdDe(dados);
  return {
    ...dados,
    ok: false,
    error: mensagemErroAuth(dados, fallback),
    ...(typeof dados.error === "string" && dados.error ? { codigoErro: dados.error } : {}),
    ...(cid ? { correlation_id: cid } : {}),
    ...(status ? { status } : {}),
  };
}
