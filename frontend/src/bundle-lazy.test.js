import { describe, expect, it, vi } from "vitest";
import { embedDeMidia, provedorDaUrl } from "./media-embed.js";
import { resumoDoArtefato, separarArtefatos } from "./artefatos-texto.js";
import { marcaDe } from "./marca-de.js";
// Consentimento: estes testes simulam usuario que ACEITOU preferencias/analiticos
// (sem aceite, gravarLocal barra a gravacao - ver consentimento.test.js).
const ACEITE = JSON.stringify({ versao: 2, categorias: { essenciais: true, preferencias: true, analiticos: true, marketing: false }, decididoEm: new Date().toISOString(), expiraEm: new Date(Date.now() + 864e5).toISOString(), registro: [] });
globalThis.localStorage = { _m: new Map([["skynet.consentimento.v1", ACEITE]]), get length() { return this._m.size; }, key(i) { return [...this._m.keys()][i] ?? null; }, getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };


// Item 3 (bundle): os helpers puros moram fora dos módulos pesados para o
// chunk inicial não baixar player/painel/logos. Estes testes travam o
// comportamento deles depois da extração.
describe("helpers puros fora do chunk pesado", () => {
  it("embedDeMidia monta embed e provedorDaUrl reconhece a origem", () => {
    expect(provedorDaUrl("https://open.spotify.com/track/abc")).toBe("spotify");
    expect(embedDeMidia("https://open.spotify.com/track/abc123"))
      .toBe("https://open.spotify.com/embed/track/abc123?utm_source=generator&theme=0");
    expect(embedDeMidia("https://exemplo.com/pagina")).toBe("");
  });

  it("separarArtefatos separa texto de bloco artefato e resumo cita fontes", () => {
    const partes = separarArtefatos('oi\n```artefato\n{"tipo":"fontes","itens":[1,2]}\n```\nfim');
    expect(partes.map((p) => p.tipo)).toEqual(["texto", "artefato", "texto"]);
    expect(resumoDoArtefato(partes[1].spec)).toBe("Reuni 2 fontes com trecho e link.");
    expect(separarArtefatos("sem bloco")).toEqual([{ tipo: "texto", conteudo: "sem bloco" }]);
  });

  it("marcaDe descobre a marca por domínio e por palavra", () => {
    expect(marcaDe("https://github.com/mlk010173/skynetchat")).toBe("github");
    expect(marcaDe("vídeo no youtube")).toBe("youtube");
    expect(marcaDe("texto qualquer")).toBe("");
  });
});

const sentryMock = vi.hoisted(() => ({ init: vi.fn(), captureException: vi.fn() }));
vi.mock("@sentry/react", () => sentryMock);

describe("sentry lazy", () => {
  it("baixa o SDK em segundo plano e entrega a fila de erros", async () => {
    const mapa = new Map();
    globalThis.localStorage = { getItem: (k) => mapa.get(k) ?? null, setItem: (k, v) => mapa.set(k, String(v)), removeItem: (k) => mapa.delete(k), key: (i) => [...mapa.keys()][i] ?? null, get length() { return mapa.size; } };
    const { salvarConsentimento } = await import("./consentimento.js");
    salvarConsentimento({ analiticos: true });
    const { capturarErro, iniciarSentry, sentryIniciado } = await import("./sentry.js");
    const dsn = "https://5737a88c9e45c80fdd668334790ec1bc@o4512676676370432.ingest.us.sentry.io/4512694348939264";
    expect(iniciarSentry({ dsn })).toBe(true);
    // ainda baixando: o erro entra na fila em vez de se perder
    expect(capturarErro(new Error("cedo demais"), { origem: "teste" })).toBe(true);
    await vi.waitFor(() => expect(sentryIniciado()).toBe(true));
    expect(sentryMock.init).toHaveBeenCalledWith(expect.objectContaining({ dsn, sendDefaultPii: false }));
    expect(sentryMock.captureException).toHaveBeenCalledWith(
      expect.any(Error), { extra: { origem: "teste" } });
    // segunda chamada não reinicia
    expect(iniciarSentry({ dsn })).toBe(false);
  });
});
