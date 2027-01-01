import { describe, expect, it } from "vitest";
import { capturarErro, dsnValido, iniciarSentry, limparEvento, sentryIniciado } from "./sentry.js";

const DSN = "https://5737a88c9e45c80fdd668334790ec1bc@o4512676676370432.ingest.us.sentry.io/4512694348939264";

describe("sentry", () => {
  it("aceita DSN no formato do Sentry e recusa lixo", () => {
    expect(dsnValido(DSN)).toBe(true);
    expect(dsnValido("")).toBe(false);
    expect(dsnValido("http://x")).toBe(false);
    expect(dsnValido(null)).toBe(false);
  });

  it("sem DSN não inicia e capturarErro devolve false", () => {
    expect(iniciarSentry({ dsn: "" })).toBe(false);
    expect(sentryIniciado()).toBe(false);
    expect(capturarErro(new Error("teste"))).toBe(false);
  });
});

describe("sentry x consentimento", () => {
  it("com DSN válido mas sem aceite de analíticos, não inicia nem captura", () => {
    // ambiente node sem localStorage = sem decisão = analíticos barrado
    expect(iniciarSentry({ dsn: DSN })).toBe(false);
    expect(sentryIniciado()).toBe(false);
    expect(capturarErro(new Error("teste"))).toBe(false);
  });
});

describe("limparEvento (scrubbing)", () => {
  it("mascara e-mail/segredo na mensagem da exceção e limpa breadcrumb from/to", () => {
    const e = limparEvento({
      exception: { values: [{ type: "Error", value: "falhou p/ pessoa@exemplo.com com sk-abcdefgh12345678" }] },
      message: "oi pessoa@exemplo.com",
      breadcrumbs: [{ category: "navigation", message: "x", data: { from: "https://a/#/x?token=1", to: "https://a/#/y#frag" } }],
      user: { email: "pessoa@exemplo.com" },
      extra: { origem: "render", texto: "não vai" },
    });
    expect(e.exception.values[0].value).not.toContain("pessoa@exemplo.com");
    expect(e.exception.values[0].value).not.toContain("sk-abcdefgh");
    expect(e.message).toBe("oi [email]");
    expect(e.breadcrumbs[0].data).toEqual({ from: "https://a/", to: "https://a/" });
    expect(e.user).toBeUndefined();
    expect(e.extra).toEqual({ origem: "render" });
  });
});
