// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Testes das funções puras do colapsável (o hook useColapsavel fica fora:
 * sem jsdom/render aqui, como no restante da suíte).
 *
 * Contrato exercitado:
 * - lerColapsavel(chave, padrao) devolve o estado gravado ou o padrão;
 * - gravarColapsavel(chave, aberto) persiste o estado;
 * - a chave no localStorage é namespaced: "skynet-colapsavel:<chave>";
 * - valor corrompido ou localStorage indisponível nunca quebram: cai
 *   para o padrão na leitura e a gravação vira no-op silencioso.
 *
 * A serialização do valor NÃO é fixada aqui de propósito: os casos usam
 * round-trip gravar -> ler (e só conferem a chave namespaced no storage),
 * para o teste não acoplar no formato ("1"/"0", "true"/"false", JSON...).
 */

class StorageFalso {
  constructor() {
    this.mapa = new Map();
  }
  get length() {
    return this.mapa.size;
  }
  key(i) {
    return [...this.mapa.keys()][i] ?? null;
  }
  getItem(k) {
    return this.mapa.has(k) ? this.mapa.get(k) : null;
  }
  setItem(k, v) {
    this.mapa.set(String(k), String(v));
  }
  removeItem(k) {
    this.mapa.delete(k);
  }
  clear() {
    this.mapa.clear();
  }
}

/** Storage que lança nos métodos indicados (modo privado, cota, bloqueio). */
function storageQueLanca({ getItem = false, setItem = false } = {}) {
  const mapa = new Map();
  return {
    mapa,
    get length() {
      return mapa.size;
    },
    key(i) {
      return [...mapa.keys()][i] ?? null;
    },
    getItem(k) {
      if (getItem) throw new Error("localStorage negado");
      return mapa.has(k) ? mapa.get(k) : null;
    },
    setItem(k, v) {
      if (setItem) throw new Error("localStorage negado");
      mapa.set(String(k), String(v));
    },
    removeItem(k) {
      mapa.delete(k);
    },
    clear() {
      mapa.clear();
    },
  };
}

/** Instala o mesmo storage em globalThis e window (o módulo pode usar qualquer um). */
function instalarStorage(storage) {
  globalThis.localStorage = storage;
  globalThis.window = { localStorage: storage };
}

/**
 * Recarrega o módulo do zero: cobre tanto implementação que lê o storage a
 * cada chamada quanto uma que capture a referência na importação.
 */
async function carregarModulo() {
  vi.resetModules();
  return import("./colapsavel.js");
}

let storage;
let mod;

beforeEach(async () => {
  storage = new StorageFalso();
  instalarStorage(storage);
  // A gravação passa pelo portão de consentimento (categoria preferencias):
  // sem aceite ela é barrada de propósito, então o teste aceita antes.
  vi.resetModules();
  const consentimento = await import("./consentimento.js");
  consentimento.salvarConsentimento({ preferencias: true }, "teste");
  mod = await carregarModulo();
});

afterEach(() => {
  delete globalThis.localStorage;
  delete globalThis.window;
  vi.restoreAllMocks();
});

describe("padrão", () => {
  it("sem nada gravado, devolve o padrão informado (aberto e fechado)", () => {
    expect(mod.lerColapsavel("painel", true)).toBe(true);
    expect(mod.lerColapsavel("painel", false)).toBe(false);
  });

  it("sem padrão informado, começa aberto", () => {
    expect(mod.lerColapsavel("painel")).toBe(true); // padrão da API: aberto
  });

  it("ler não grava nada no storage", () => {
    mod.lerColapsavel("painel", true);
    expect(storage.getItem("skynet-colapsavel:painel")).toBeNull();
  });
});

describe("persistência", () => {
  it("gravar aberto e ler de volta, mesmo com padrão fechado", () => {
    mod.gravarColapsavel("painel", true);
    expect(mod.lerColapsavel("painel", false)).toBe(true);
  });

  it("gravar fechado e ler de volta, mesmo com padrão aberto", () => {
    mod.gravarColapsavel("painel", false);
    expect(mod.lerColapsavel("painel", true)).toBe(false);
  });

  it("sobrescreve o estado anterior a cada gravação", () => {
    mod.gravarColapsavel("painel", true);
    expect(mod.lerColapsavel("painel", false)).toBe(true);
    mod.gravarColapsavel("painel", false);
    expect(mod.lerColapsavel("painel", true)).toBe(false);
    mod.gravarColapsavel("painel", true);
    expect(mod.lerColapsavel("painel", false)).toBe(true);
  });

  it("sobrevive a recarregar o módulo (nova sessão, mesmo storage)", async () => {
    mod.gravarColapsavel("painel", true);
    const recarregado = await carregarModulo();
    expect(recarregado.lerColapsavel("painel", false)).toBe(true);
  });

  it("chaves diferentes são independentes", () => {
    mod.gravarColapsavel("painel-a", true);
    mod.gravarColapsavel("painel-b", false);
    expect(mod.lerColapsavel("painel-a", false)).toBe(true);
    expect(mod.lerColapsavel("painel-b", true)).toBe(false);
    expect(mod.lerColapsavel("painel-c", true)).toBe(true);
  });

  it("não mexe em chaves alheias já existentes", () => {
    storage.setItem("outra-coisa", "fica");
    mod.gravarColapsavel("painel", true);
    expect(storage.getItem("outra-coisa")).toBe("fica");
  });
});

describe("chave namespaced", () => {
  it("grava só em skynet-colapsavel:<chave>, nunca na chave crua", () => {
    mod.gravarColapsavel("painel", true);
    expect(storage.getItem("skynet-colapsavel:painel")).not.toBeNull();
    expect(storage.getItem("painel")).toBeNull();
    expect(typeof storage.getItem("skynet-colapsavel:painel")).toBe("string");
    expect(storage.getItem("skynet-colapsavel:painel")).not.toBe("");
  });

  it("ignora valor gravado na chave crua, sem o namespace", () => {
    // Copia o valor bruto que o próprio módulo grava para a chave crua:
    // se a leitura olhasse a chave crua, devolveria aberto em vez do padrão.
    mod.gravarColapsavel("outra", true);
    storage.setItem("painel", storage.getItem("skynet-colapsavel:outra"));
    expect(mod.lerColapsavel("painel", false)).toBe(false);
  });
});

describe("valor corrompido", () => {
  it.each(["{não é json", "banana", "", "null", "{}", "[]", "undefined"])(
    "valor %j na chave namespaced cai para o padrão, sem quebrar",
    (lixo) => {
      storage.setItem("skynet-colapsavel:painel", lixo);
      expect(mod.lerColapsavel("painel", true)).toBe(true);
      expect(mod.lerColapsavel("painel", false)).toBe(false);
    },
  );

  it("gravar por cima de valor corrompido recupera o estado", () => {
    storage.setItem("skynet-colapsavel:painel", "{não é json");
    mod.gravarColapsavel("painel", false);
    expect(mod.lerColapsavel("painel", true)).toBe(false);
  });
});

describe("localStorage indisponível", () => {
  it("getItem lançando: ler devolve o padrão, sem quebrar", async () => {
    instalarStorage(storageQueLanca({ getItem: true }));
    const m = await carregarModulo();
    expect(() => m.lerColapsavel("painel", true)).not.toThrow();
    expect(m.lerColapsavel("painel", true)).toBe(true);
    expect(m.lerColapsavel("painel", false)).toBe(false);
  });

  it("setItem lançando: gravar vira no-op silencioso e ler segue no padrão", async () => {
    instalarStorage(storageQueLanca({ setItem: true }));
    const m = await carregarModulo();
    expect(() => m.gravarColapsavel("painel", true)).not.toThrow();
    expect(m.lerColapsavel("painel", false)).toBe(false);
  });

  it("getItem e setItem lançando: nenhuma das funções quebra", async () => {
    instalarStorage(storageQueLanca({ getItem: true, setItem: true }));
    const m = await carregarModulo();
    expect(() => m.gravarColapsavel("painel", true)).not.toThrow();
    expect(m.lerColapsavel("painel", true)).toBe(true);
  });

  it("sem localStorage (ambiente sem navegador): padrão na leitura, gravação no-op", async () => {
    delete globalThis.localStorage;
    delete globalThis.window;
    const m = await carregarModulo();
    expect(m.lerColapsavel("painel", true)).toBe(true);
    expect(() => m.gravarColapsavel("painel", true)).not.toThrow();
    expect(m.lerColapsavel("painel", false)).toBe(false);
  });

  it("localStorage nulo: padrão na leitura, gravação no-op", async () => {
    instalarStorage(null);
    const m = await carregarModulo();
    expect(m.lerColapsavel("painel", true)).toBe(true);
    expect(() => m.gravarColapsavel("painel", true)).not.toThrow();
  });

  it("acesso ao localStorage lançando (getter bloqueado): não quebra", async () => {
    const getterQueLanca = {
      configurable: true,
      get() {
        throw new Error("localStorage bloqueado");
      },
    };
    Object.defineProperty(globalThis, "localStorage", getterQueLanca);
    const janela = {};
    Object.defineProperty(janela, "localStorage", getterQueLanca);
    globalThis.window = janela;
    const m = await carregarModulo();
    expect(m.lerColapsavel("painel", true)).toBe(true);
    expect(() => m.gravarColapsavel("painel", true)).not.toThrow();
  });
});
