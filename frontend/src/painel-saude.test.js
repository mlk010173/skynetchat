import { describe, expect, it } from "vitest";
import { formatarMs, resumirStatus } from "./painel-saude.js";
import { limparErrosLocais, listarErrosLocais, registrarErroLocal } from "./erros-locais.js";

describe("resumirStatus", () => {
  it("payload inválido não inventa online", () => {
    expect(resumirStatus(null).cartoes).toEqual([]);
    expect(resumirStatus({ ok: false }).cartoes).toEqual([]);
  });
  it("classifica motores, modelos e secret ausente", () => {
    const r = resumirStatus({
      ok: true, banco: "ok", resposta_ms: 120, verificado_em: "2026-12-28T00:00:00Z",
      integracoes: [
        { motor: "render-agente", ok: true, status: 200, ms: 90 },
        { motor: "fallback-imagem", ok: false, erro: "timeout", ms: 800 },
      ],
      modelos: { medidos: 17, saudaveis: 9, detalhe: [{ modelo: "m1", ok: false, em_espera: true, falhas: 3, latencia_ms: 500 }] },
      chaves: { resend: true, huggingface: false },
      uso_24h: { chamadas_api: 2, erros: 2, taxa_erro: 1 },
    }, 450);
    const por = Object.fromEntries(r.cartoes.map((c) => [c.id, c.estado]));
    expect(por.supabase).toBe("ok");
    expect(por["render-agente"]).toBe("ok");
    expect(por["fallback-imagem"]).toBe("falha");
    expect(por.modelos).toBe("alerta");
    expect(por["chave-huggingface"]).toBe("alerta");
    expect(r.modelos[0].detalhe).toBe("em cooldown");
    expect(formatarMs(null)).toBe("—");
  });
});

describe("erros locais", () => {
  it("registra truncado, lista e limpa", () => {
    limparErrosLocais();
    registrarErroLocal("erro", "x".repeat(300));
    const lista = listarErrosLocais();
    expect(lista).toHaveLength(1);
    expect(lista[0].mensagem.length).toBeLessThanOrEqual(180);
    limparErrosLocais();
    expect(listarErrosLocais()).toEqual([]);
  });
});
