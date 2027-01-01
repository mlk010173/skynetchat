import { describe, expect, it, vi } from "vitest";
import { chaveMensagem, encerrarRecursosHome, revogarUrlObjeto, urlsObjetoDaHome } from "./home-recursos.js";

describe("chaveMensagem", () => {
  it("mid/id vencem a posição (troca de conversa não reaproveita DOM)", () => {
    expect(chaveMensagem({ mid: "m1" }, 5)).toBe("m1");
    expect(chaveMensagem({ id: 42 }, 0)).toBe("42");
    expect(chaveMensagem({ atividadeEventos: { taskId: "t9" } }, 2)).toBe("t9");
    expect(chaveMensagem({ role: "user", started: 123 }, 2)).toBe("user-123");
    expect(chaveMensagem({ role: "user" }, 2)).toBe("pos-2");
  });
});

describe("object URLs", () => {
  it("só revoga blob: e deduplica áudio/anexos/bolhas", () => {
    const revogar = vi.fn();
    expect(revogarUrlObjeto("https://x/y.png", revogar)).toBe(false);
    expect(revogarUrlObjeto("data:image/png;base64,AA", revogar)).toBe(false);
    expect(revogarUrlObjeto("blob:http://a/1", revogar)).toBe(true);
    expect(revogar).toHaveBeenCalledTimes(1);
    expect(urlsObjetoDaHome({
      audioUrl: "blob:a",
      prints: [{ url: "blob:b" }, { url: "data:image/png;base64,AA" }],
      messages: [{ anexos: [{ url: "blob:b" }, { url: "blob:c" }] }],
    })).toEqual(["blob:a", "blob:b", "blob:c"]);
  });
});

describe("encerrarRecursosHome (unmount)", () => {
  it("aborta stream/mídia, cancela pesquisa e microfone, limpa timer e revoga", () => {
    const abort = vi.fn(); const abortMidia = vi.fn(); const cancelar = vi.fn();
    const revogar = vi.fn(); const limparIntervalo = vi.fn();
    const token = { cancelada: false };
    const refs = {
      abortRef: { current: { abort } },
      midiaAbortRef: { current: { abort: abortMidia } },
      pesquisaTokenRef: { current: token },
      gravadorRef: { current: { cancelar } },
      micTimer: { current: 7 },
      estadoAtual: { audioUrl: "blob:audio", prints: [{ url: "blob:anexo" }], messages: [] },
    };
    encerrarRecursosHome(refs, { revogar, limparIntervalo });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(abortMidia).toHaveBeenCalledTimes(1);
    expect(cancelar).toHaveBeenCalledTimes(1);
    expect(token.cancelada).toBe(true);
    expect(limparIntervalo).toHaveBeenCalledWith(7);
    expect(revogar.mock.calls.map((c) => c[0])).toEqual(["blob:audio", "blob:anexo"]);
    expect(refs.gravadorRef.current).toBeNull();
    expect(refs.micTimer.current).toBeNull();
  });

  it("recurso que lança não impede os outros", () => {
    const abortMidia = vi.fn();
    encerrarRecursosHome({
      abortRef: { current: { abort() { throw new Error("x"); } } },
      midiaAbortRef: { current: { abort: abortMidia } },
    }, { revogar: vi.fn(), limparIntervalo: vi.fn() });
    expect(abortMidia).toHaveBeenCalledTimes(1);
  });
});
