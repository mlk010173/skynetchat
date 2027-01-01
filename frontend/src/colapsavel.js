// colapsavel — estado aberto/fechado de seções colapsáveis, persistido.
//
// API (contrato com as outras frentes — não renomear):
//   lerColapsavel(chave, padrao = true)    -> boolean
//   gravarColapsavel(chave, aberto)        -> boolean (true se persistiu)
//   useColapsavel(chave, padrao = true)    -> [aberto, alternar, definir]
//
// Persistência: localStorage na chave `skynet-colapsavel:<chave>`, valor
// "1" (aberto) ou "0" (fechado). A gravação passa por gravarLocal
// (consentimento.js), o único caminho permitido de escrita no repo: a
// chave cai na categoria "preferencias", então sem aceite dessa categoria
// nada é gravado — mas o estado em memória continua funcionando e
// sincronizando na aba. Leitura tolera "true"/"false" de gravações
// antigas/manuais; qualquer outro conteúdo (ou ausência) cai no padrão.
//
// Sincronização:
//   - mesma aba: gravarColapsavel dispara o CustomEvent
//     "skynet:colapsavel" com detail { chave, aberto }, e toda instância
//     do hook com a mesma chave acompanha;
//   - entre abas: o hook escuta o evento "storage" da chave (inclusive
//     remoção da chave e limpeza total do storage, que voltam ao padrão).
// Os listeners são removidos no cleanup do efeito — sem vazamento.
//
// Segurança de ambiente: nada aqui quebra sem window/localStorage (SSR,
// Node, modo privado, iframe sem permissão). Sem armazenamento, ler
// devolve o padrão e gravar devolve false, mantendo só o estado em
// memória. Chave vazia/só espaços não tem identidade: ler devolve o
// padrão, gravar não faz nada (false) e o hook vira estado efêmero.

import { useCallback, useEffect, useRef, useState } from "react";
import { gravarLocal } from "./consentimento.js";

const PREFIXO = "skynet-colapsavel:";
const EVENTO = "skynet:colapsavel";

/** Chave lógica normalizada: string sem espaços nas pontas ("" = inválida). */
function normalizarChave(chave) {
  return String(chave ?? "").trim();
}

/** Nome completo no localStorage, ou null para chave inválida. */
function chaveArmazenamento(chave) {
  const nome = normalizarChave(chave);
  return nome ? PREFIXO + nome : null;
}

/** Valor bruto gravado -> boolean; conteúdo desconhecido cai no padrão. */
function decodificar(bruto, padrao) {
  if (bruto === "1" || bruto === "true") return true;
  if (bruto === "0" || bruto === "false") return false;
  return Boolean(padrao);
}

/**
 * Onde escutar/disparar eventos: window no navegador; globalThis como
 * reserva (testes em Node). Null quando não há alvo utilizável.
 */
function alvoEventos() {
  try {
    if (typeof window !== "undefined" && window?.addEventListener) return window;
  } catch {
    /* acesso a window barrado: tenta o global abaixo */
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis?.addEventListener) return globalThis;
  } catch {
    /* sem alvo: sincronização desligada, estado local segue valendo */
  }
  return null;
}

/** Avisa as outras instâncias na mesma aba (silencioso sem CustomEvent). */
function avisarMesmaAba(chave, aberto) {
  try {
    const alvo = alvoEventos();
    if (!alvo?.dispatchEvent) return;
    const Construtor = alvo.CustomEvent ?? (typeof CustomEvent !== "undefined" ? CustomEvent : null);
    if (!Construtor) return;
    alvo.dispatchEvent(new Construtor(EVENTO, { detail: { chave, aberto } }));
  } catch {
    /* ambiente exótico: a persistência já foi tentada, não quebra o clique */
  }
}

/**
 * Lê o estado salvo de uma seção colapsável.
 * Sem valor salvo (ou sem armazenamento) devolve `padrao`.
 */
export function lerColapsavel(chave, padrao = true) {
  const nome = chaveArmazenamento(chave);
  if (!nome) return Boolean(padrao);
  try {
    return decodificar(globalThis.localStorage?.getItem(nome), padrao);
  } catch {
    // Modo privado / armazenamento desativado / SSR: vale o padrão.
    return Boolean(padrao);
  }
}

/**
 * Grava o estado de uma seção e avisa as instâncias na mesma aba.
 * Devolve true só se persistiu de fato (false sem consentimento de
 * "preferencias", sem armazenamento ou com chave inválida) — o aviso
 * para a mesma aba acontece mesmo assim, para a UI não dessincronizar.
 */
export function gravarColapsavel(chave, aberto) {
  const nome = chaveArmazenamento(chave);
  if (!nome) return false;
  const valor = Boolean(aberto);
  let gravou = false;
  try {
    gravou = gravarLocal(nome, valor ? "1" : "0");
  } catch {
    gravou = false;
  }
  avisarMesmaAba(normalizarChave(chave), valor);
  return gravou;
}

/**
 * Hook de seção colapsável persistida.
 * Retorna [aberto, alternar, definir]:
 *   - alternar() inverte o estado (devolve o novo valor);
 *   - definir(aberto) fixa o estado; aceita também função
 *     (anterior) => proximo, no estilo do setState (devolve o novo valor).
 * `padrao` só vale enquanto não há valor salvo — trocar o padrão depois
 * não sobrescreve a escolha do usuário. Trocar a `chave` relê o estado
 * da nova chave. Instâncias com a mesma chave (nesta aba ou em outra)
 * ficam em sincronia.
 */
export function useColapsavel(chave, padrao = true) {
  const chaveNorm = normalizarChave(chave);
  const padraoBool = Boolean(padrao);
  const [aberto, setAberto] = useState(() => lerColapsavel(chaveNorm, padraoBool));

  // Espelho síncrono do estado: alternar/definir precisam do valor atual
  // mesmo em cliques rápidos, antes do próximo render.
  const abertoRef = useRef(aberto);
  const aplicar = useCallback((valor) => {
    abertoRef.current = valor;
    setAberto(valor);
  }, []);

  // Troca de chave: relê o estado salvo da nova seção. Mudança só de
  // `padrao` não relê (padrão não é prop controlada).
  const chaveAnteriorRef = useRef(chaveNorm);
  useEffect(() => {
    if (chaveAnteriorRef.current === chaveNorm) return;
    chaveAnteriorRef.current = chaveNorm;
    aplicar(lerColapsavel(chaveNorm, padraoBool));
  }, [chaveNorm, padraoBool, aplicar]);

  // Sincronização: mesma aba via CustomEvent, outras abas via "storage".
  useEffect(() => {
    const alvo = alvoEventos();
    if (!alvo || !chaveNorm) return undefined;
    const nome = PREFIXO + chaveNorm;

    const aoMudarNaAba = (evento) => {
      const detalhe = evento?.detail;
      if (detalhe?.chave !== chaveNorm) return;
      if (typeof detalhe.aberto === "boolean") aplicar(detalhe.aberto);
    };

    const aoMudarEmOutraAba = (evento) => {
      // key null = storage limpo por inteiro; remoção da chave chega
      // com newValue null. Os dois casos voltam ao padrão.
      if (evento?.key !== nome && evento?.key !== null) return;
      try {
        // Ignora evento vindo de outro armazenamento (sessionStorage).
        if (evento?.storageArea && globalThis.localStorage && evento.storageArea !== globalThis.localStorage) return;
      } catch {
        /* sem acesso ao localStorage: aceita o evento pelo nome da chave */
      }
      aplicar(evento.key === null ? padraoBool : decodificar(evento.newValue, padraoBool));
    };

    alvo.addEventListener(EVENTO, aoMudarNaAba);
    alvo.addEventListener("storage", aoMudarEmOutraAba);
    return () => {
      alvo.removeEventListener(EVENTO, aoMudarNaAba);
      alvo.removeEventListener("storage", aoMudarEmOutraAba);
    };
  }, [chaveNorm, padraoBool, aplicar]);

  const definir = useCallback(
    (valor) => {
      const proximo = typeof valor === "function" ? Boolean(valor(abertoRef.current)) : Boolean(valor);
      aplicar(proximo);
      // Persiste e avisa as outras instâncias; esta já aplicou acima e
      // o próprio aviso volta com o mesmo valor (sem render extra).
      gravarColapsavel(chaveNorm, proximo);
      return proximo;
    },
    [chaveNorm, aplicar],
  );

  const alternar = useCallback(() => definir(!abertoRef.current), [definir]);

  return [aberto, alternar, definir];
}
