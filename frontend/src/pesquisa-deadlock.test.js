// Deadlock da fila do leitor (P1): retry segurando o slot travava as 2
// buscas simultâneas para sempre quando o leitor respondia 429.
import { afterEach, describe, expect, it, vi } from "vitest";
import { noticias } from "./pesquisa.js";

afterEach(() => vi.unstubAllGlobals());

describe("pesquisa: fila do leitor sem deadlock", () => {
  it("duas buscas concorrentes com 429 nas primeiras tentativas terminam", async () => {
    let chamadas = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      chamadas += 1;
      if (chamadas <= 2) return { ok: false, status: 429, text: async () => "" };
      return {
        ok: true,
        status: 200,
        text: async () =>
          "1. [Manchete de teste](https://g1.globo.com/noticia)\n" +
          "Resumo suficientemente longo da manchete de teste aqui.\n",
      };
    }));
    const [a, b] = await Promise.all([
      noticias("tema deadlock um"),
      noticias("tema deadlock dois"),
    ]);
    expect(Array.isArray(a)).toBe(true);
    expect(Array.isArray(b)).toBe(true);
    expect(chamadas).toBeGreaterThan(2); // houve retry de verdade
  }, 15000);
});
