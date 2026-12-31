import { describe, expect, it } from "vitest";
import {
  lerModoInteligencia,
  modoDeLegado,
  modeloLeve,
  normalizarCatalogo,
  normalizarModo,
  payloadInteligencia, resumoFallback,
  resumirModelosAvancado,
  salvarModoInteligencia,
} from "./inteligencia.js";
// Consentimento: estes testes simulam usuario que ACEITOU preferencias/analiticos
// (sem aceite, gravarLocal barra a gravacao - ver consentimento.test.js).
const ACEITE = JSON.stringify({ versao: 2, categorias: { essenciais: true, preferencias: true, analiticos: true, marketing: false }, decididoEm: new Date().toISOString(), expiraEm: new Date(Date.now() + 864e5).toISOString(), registro: [] });
globalThis.localStorage = { _m: new Map([["skynet.consentimento.v1", ACEITE]]), get length() { return this._m.size; }, key(i) { return [...this._m.keys()][i] ?? null; }, getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };


// Formato real do GET /functions/v1/models (conferido em produção).
const MODELS = {
  ok: true,
  ai_configured: true,
  automatico: [{ id: "auto" }, { id: "melhor" }],
  models: [
    { id: "nvidia/nemotron-3-ultra-550b-a55b", label: "Nemotron Ultra 550B", tier: "potente", provider: "primary", latencia_ms: 1655, taxa_sucesso: 97, em_cooldown: false },
    { id: "nvidia/nemotron-3.5-lightning-30b-a3b", label: "Nemotron Lightning", tier: "rapido", provider: "primary", latencia_ms: 401, taxa_sucesso: 99, em_cooldown: false },
    { id: "nvidia/nemotron-3.5-bolt-e4b", label: "Nemotron Bolt", tier: "rapido", provider: "primary", latencia_ms: 430, taxa_sucesso: 96, em_cooldown: false },
    { id: "qwen/qwen4-35b-a3b", label: "Qwen4 35B", tier: "equilibrado", provider: "primary", latencia_ms: null, taxa_sucesso: null, em_cooldown: false },
  ],
};

// Formato real do GET /functions/v1/status (recorte).
const STATUS = {
  ok: true,
  verificado_em: "2026-12-28T04:45:36.152Z",
  uso_24h: { chamadas_api: 2, erros: 2, taxa_erro: 1 },
  modelos: {
    medidos: 17,
    saudaveis: 9,
    detalhe: [
      { modelo: "nvidia/nemotron-3.5-lightning-30b-a3b", ok: true, ms: 401, falhas: 8, em_espera: false, visto: "2026-12-28T04:19:22.959+00:00" },
      { modelo: "stepfun-ai/step-5-preview", ok: false, ms: 0, falhas: 7, em_espera: false, visto: "2026-12-28T02:06:00.478+00:00" },
    ],
  },
};

describe("modos de inteligência", () => {
  it("normaliza valores desconhecidos para automático", () => {
    expect(normalizarModo("leve")).toBe("leve");
    expect(normalizarModo("MAXIMO")).toBe("maximo");
    expect(normalizarModo("turbo")).toBe("automatico");
    expect(normalizarModo(null)).toBe("automatico");
  });

  it("persiste e relê a preferência; storage quebrado não derruba", () => {
    const memoria = new Map();
    const storage = { getItem: (k) => memoria.get(k) ?? null, setItem: (k, v) => memoria.set(k, v) };
    expect(salvarModoInteligencia("leve", storage)).toBe("leve");
    expect(lerModoInteligencia(storage)).toBe("leve");
    const quebrado = { getItem: () => { throw new Error("privado"); }, setItem: () => { throw new Error("privado"); } };
    expect(lerModoInteligencia(quebrado)).toBe("automatico");
    expect(salvarModoInteligencia("maximo", quebrado)).toBe("maximo");
  });

  it("payload transmite modo + model que o backend atual entende", () => {
    expect(payloadInteligencia("automatico", MODELS)).toEqual({ modo: "automatico", model: "auto", nota: null });
    expect(payloadInteligencia("maximo", MODELS)).toEqual({ modo: "maximo", model: "melhor", nota: null });
    // leve = leve habilitado mais saudável (lightning: 99% > bolt: 96%)
    expect(payloadInteligencia("leve", MODELS).model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(payloadInteligencia("leve", MODELS).modo).toBe("leve");
    expect(payloadInteligencia("especifico", MODELS, "qwen/qwen4-35b-a3b"))
      .toEqual({ modo: "especifico", model: "qwen/qwen4-35b-a3b", nota: null });
    // específico sem id válido volta para automático, sem fingir escolha
    expect(payloadInteligencia("especifico", MODELS, null).modo).toBe("automatico");
  });

  it("leve degrada honestamente sem catálogo ou com leves em cooldown", () => {
    expect(modeloLeve(null)).toEqual({ id: "auto", degradado: true });
    expect(payloadInteligencia("leve", null).nota).toMatch(/nenhum modelo leve/i);
    const cooldown = {
      models: MODELS.models.map((m) => (m.tier === "rapido" ? { ...m, em_cooldown: true } : m)),
    };
    const escolha = modeloLeve(cooldown);
    expect(escolha.id).toBe("qwen/qwen4-35b-a3b"); // sobe para o equilibrado
    expect(escolha.degradado).toBe(true);
  });

  it("catálogo ignora auto/melhor e duplicados", () => {
    const ids = normalizarCatalogo({ models: [{ id: "auto" }, { id: "a/b" }, { id: "a/b" }, "c/d"] }).map((m) => m.id);
    expect(ids).toEqual(["a/b", "c/d"]);
    expect(normalizarCatalogo(null)).toEqual([]);
  });
});

describe("área avançada (/models + /status)", () => {
  it("cruza habilitados com disponibilidade e uso medidos", () => {
    const resumo = resumirModelosAvancado(MODELS, STATUS);
    expect(resumo.linhas).toHaveLength(4);
    const lightning = resumo.linhas.find((l) => l.id.includes("lightning"));
    expect(lightning.disponivel).toBe(true);
    expect(lightning.falhas).toBe(8);
    expect(lightning.taxaSucesso).toBe(99);
    // sem medição no /status: disponibilidade desconhecida, não "online"
    const qwen = resumo.linhas.find((l) => l.id.includes("qwen"));
    expect(qwen.disponivel).toBeNull();
    expect(qwen.latenciaMs).toBeNull();
    expect(resumo.uso24h).toEqual({ chamadas: 2, erros: 2, taxaErro: 1 });
    expect(resumo.medidos).toBe(17);
    expect(resumo.saudaveis).toBe(9);
  });

  it("sem respostas reais, devolve vazio sem inventar números", () => {
    const resumo = resumirModelosAvancado(null, null);
    expect(resumo.linhas).toEqual([]);
    expect(resumo.uso24h).toBeNull();
    expect(resumo.aiConfigurada).toBe(false);
  });

  it("modelo em cooldown aparece indisponível mesmo sem medição", () => {
    const resumo = resumirModelosAvancado(
      { models: [{ id: "a/b", tier: "rapido", em_cooldown: true }] },
      null,
    );
    expect(resumo.linhas[0].disponivel).toBe(false);
  });
});

describe("resumoFallback (fallback exibido, sem inventar)", () => {
  it("sem modelo informado pelo servidor, não exibe nada", () => {
    expect(resumoFallback({ modeloPedido: "auto", modeloUsado: null, tentativas: [] })).toBeNull();
    expect(resumoFallback({ modeloPedido: "a/b", modeloUsado: "auto", tentativas: ["a/b!"] })).toBeNull();
  });
  it("auto/melhor virando id real não é fallback", () => {
    expect(resumoFallback({ modeloPedido: "melhor", modeloUsado: "x/y", tentativas: ["x/y"] })).toBeNull();
  });
  it("tentativa que falhou vira fallback com total", () => {
    expect(resumoFallback({ modeloPedido: "auto", modeloUsado: "x/y", tentativas: ["a/b!", "x/y"] }))
      .toEqual({ usado: "x/y", falharam: ["a/b"], total: 2 });
  });
  it("pedido específico trocado pelo roteador é fallback mesmo sem lista", () => {
    expect(resumoFallback({ modeloPedido: "a/b", modeloUsado: "x/y", tentativas: [] })?.usado).toBe("x/y");
  });
});

describe("migração do seletor legado 4.0/4.5", () => {
  const storageDe = (inicial) => {
    const memoria = new Map(Object.entries(inicial));
    return { memoria, getItem: (k) => memoria.get(k) ?? null, setItem: (k, v) => memoria.set(k, v) };
  };

  it("4.0 vira Leve e 4.5/4.5pro viram Máximo, gravando na chave nova", () => {
    expect(modoDeLegado("4.0")).toBe("leve");
    expect(modoDeLegado("4.5")).toBe("maximo");
    expect(modoDeLegado("4.5pro")).toBe("maximo");
    expect(modoDeLegado("turbo")).toBeNull();
    const st = storageDe({ "skynet-modo": "4.0" });
    expect(lerModoInteligencia(st)).toBe("leve");
    expect(st.memoria.get("skynet-inteligencia")).toBe("leve");
    expect(st.memoria.get("skynet-modo")).toBe("4.0"); // legado intacto p/ rollback
    expect(lerModoInteligencia(storageDe({ "skynet-modo": "4.5pro" }))).toBe("maximo");
  });

  it("preferência nova já salva vence o legado; sem nada, Automático", () => {
    expect(lerModoInteligencia(storageDe({ "skynet-inteligencia": "automatico", "skynet-modo": "4.5" })))
      .toBe("automatico");
    expect(lerModoInteligencia(storageDe({ "skynet-inteligencia": "especifico", "skynet-modo": "4.0" })))
      .toBe("especifico");
    expect(lerModoInteligencia(storageDe({}))).toBe("automatico");
  });
});
