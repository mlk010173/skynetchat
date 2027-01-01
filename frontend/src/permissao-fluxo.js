// SKYNET · fluxo do cartão de permissão (permissão -> decisão -> execução).
//
// O cartão chega no meio do stream, com o chat ainda "busy". Antes, clicar
// em "Autorizar e executar" nesse instante registrava a decisão no backend
// mas a retomada caía no guard silencioso do send() (busy) e nada acontecia
// na tela: o botão parecia morto. Erro de rede na decisão também sumia sem
// feedback (api() lança, ninguém capturava), negar não marcava o cartão como
// resolvido e autorizar marcava `resolvido` mas o render ignorava o campo,
// deixando os botões clicáveis para sempre (duplo clique = dupla retomada).
//
// Este módulo é a parte pura/testável: estado do cartão e transições.
// Quem chama (Home.jsx) faz a rede; aqui só decide o que a tela mostra.

/** Estados possíveis do cartão, derivados do objeto `permissao` da mensagem. */
export function estadoCartao(perm) {
  if (!perm) return "ausente";
  if (!perm.id) return "sem-id"; // backend não conseguiu registrar o pedido
  if (perm.decidindo) return "decidindo";
  if (perm.resolvido) return perm.negado ? "negado" : "autorizado";
  if (perm.erroDecisao) return "erro";
  return "pendente";
}

/** Só o estado pendente/erro aceita clique; o resto é terminal ou em curso. */
export function podeDecidir(perm) {
  const e = estadoCartao(perm);
  return e === "pendente" || e === "erro";
}

/**
 * Rótulo imediato do botão clicado. Antes, clicar em "Negar" mostrava
 * "Registrando…" no botão de AUTORIZAR (o rótulo não sabia a escolha).
 * Agora a transição "decidindo" guarda `escolha` e cada botão sabe se
 * foi ele: "Autorizando…" / "Negando…" com spinner no clicado, o outro
 * só desabilitado.
 */
export function rotuloBotaoDecisao(perm, autorizar) {
  if (estadoCartao(perm) === "decidindo" && perm.escolha === (autorizar ? "autorizar" : "negar")) {
    return autorizar ? "Autorizando…" : "Negando…";
  }
  return autorizar ? "Autorizar e executar" : "Negar";
}

/** O spinner vai só no botão que a pessoa clicou. */
export function decisaoEmCurso(perm, autorizar) {
  return estadoCartao(perm) === "decidindo" && perm.escolha === (autorizar ? "autorizar" : "negar");
}

/**
 * Aplica uma transição ao cartão da mensagem dona do pedido.
 * Devolve a MESMA lista quando nada muda (evita re-render à toa).
 * transicao: "decidindo" | "autorizado" | "negado" | "erro" (+ mensagem)
 * `escolha` ("autorizar" | "negar") acompanha o "decidindo" para o
 * feedback imediato cair no botão certo.
 */
export function aplicarTransicao(messages, pedidoId, transicao, erro = null, escolha = null) {
  if (!Array.isArray(messages) || !pedidoId) return messages;
  let mudou = false;
  const proxima = messages.map((m) => {
    if (m?.permissao?.id !== pedidoId) return m;
    const atual = m.permissao;
    let permissao = atual;
    if (transicao === "decidindo") {
      permissao = { ...atual, decidindo: true, erroDecisao: null, escolha: escolha === "negar" ? "negar" : "autorizar" };
    } else if (transicao === "autorizado") {
      permissao = { ...atual, decidindo: false, resolvido: true, negado: false, erroDecisao: null, escolha: null };
    } else if (transicao === "negado") {
      permissao = { ...atual, decidindo: false, resolvido: true, negado: true, erroDecisao: null, escolha: null };
    } else if (transicao === "erro") {
      permissao = { ...atual, decidindo: false, escolha: null, erroDecisao: String(erro || "Não consegui registrar a decisão.") };
    }
    if (permissao === atual) return m;
    mudou = true;
    return { ...m, permissao };
  });
  return mudou ? proxima : messages;
}

/**
 * O que fazer depois que o backend aceitou a autorização:
 * - chat livre: retomar já;
 * - chat ocupado (stream ainda fechando): enfileirar a retomada para o
 *   instante em que busy cair — nunca descartar em silêncio.
 */
export function destinoRetomada({ ocupado }) {
  return ocupado ? "enfileirar" : "retomar-agora";
}

/**
 * Resumo legível do cartão, mesmo para pedido gravado antes da correção
 * do backend (`Gerar imagem: {"prompt":"Lua roxa"}`): extrai o campo
 * humano do JSON legado em vez de mostrar o JSON cru. Resumo já humano
 * passa intacto; sem campo legível, cai no rótulo da ferramenta.
 */
const CAMPOS_LEGIVEIS = ["prompt", "consulta", "query", "titulo", "pedido", "texto", "nome", "url", "cidade", "expressao", "cmd", "alvo", "ferramenta"];
const PREFIXO_LEGIVEL = { prompt: "imagem", cmd: "comando", consulta: "pesquisa", url: "página", cidade: "clima em" };

export function resumoLegivel(perm) {
  const bruto = String(perm?.resumo ?? "").replace(/\s+/g, " ").trim();
  const rotulo = String(perm?.rotulo || perm?.ferramenta || "esta ação");
  if (!bruto) return "o SKYNET quer executar esta ação";
  const inicioJson = bruto.indexOf("{");
  if (inicioJson < 0) return bruto;
  try {
    const dados = JSON.parse(bruto.slice(inicioJson));
    for (const campo of CAMPOS_LEGIVEIS) {
      const valor = String(dados?.[campo] ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
      if (valor) return `${PREFIXO_LEGIVEL[campo] ?? rotulo}: ${valor}`;
    }
  } catch { /* JSON truncado/ilegível: não mostrar cru */ }
  const antes = bruto.slice(0, inicioJson).replace(/[:\-–]\s*$/, "").trim();
  return antes || rotulo;
}
