import { describe, expect, it } from "vitest";
import { capturarErro, dsnValido, iniciarSentry, sentryIniciado } from "./sentry.js";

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
