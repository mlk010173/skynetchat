// Testes da Frente A (P0 frontend): artefato XSS, token fora da URL,
// memória local por usuário + limpeza no logout, loading com catch e
// scroll das 7 páginas internas. Consentimento tem suíte própria
// (consentimento.test.js / cookies-reserva.test.js).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CSP_ARTEFATO, SANDBOX_ARTEFATO, documentoArtefato } from "./artefato-doc.js";
import { baseDoApp, urlSemSegredos } from "./auth-helpers.js";

const ler = (caminho) => readFileSync(new URL(caminho, import.meta.url), "utf8");

class StorageFalso {
  constructor() { this.mapa = new Map(); }
  getItem(k) { return this.mapa.has(k) ? this.mapa.get(k) : null; }
  setItem(k, v) { this.mapa.set(k, String(v)); }
  removeItem(k) { this.mapa.delete(k); }
  key(i) { return [...this.mapa.keys()][i] ?? null; }
  get length() { return this.mapa.size; }
}

beforeEach(() => {
  vi.resetModules();
  globalThis.localStorage = new StorageFalso();
  globalThis.sessionStorage = new StorageFalso();
  // consentimento aceito p/ categorias não essenciais (preferências)
  globalThis.localStorage.setItem(
    "skynet.consentimento.v1",
    JSON.stringify({
      versao: 2,
      categorias: { essenciais: true, preferencias: true, analiticos: false, marketing: false },
      decididoEm: new Date().toISOString(),
      expiraEm: new Date(Date.now() + 86400000).toISOString(),
    }),
  );
});
afterEach(() => {
  delete globalThis.localStorage;
  delete globalThis.sessionStorage;
});

/* ---------------------------------------------------------- artefato XSS */

describe("artefato: sandbox sem same-origin + CSP", () => {
  it("sandbox nunca inclui allow-same-origin (origem opaca, sem sessão)", () => {
    expect(SANDBOX_ARTEFATO).not.toContain("allow-same-origin");
    expect(SANDBOX_ARTEFATO).toContain("allow-scripts");
  });

  it("CSP corta rede, frames, objetos e form para fora", () => {
    expect(CSP_ARTEFATO).toContain("default-src 'none'");
    expect(CSP_ARTEFATO).toContain("connect-src 'none'");
    expect(CSP_ARTEFATO).toContain("frame-src 'none'");
    expect(CSP_ARTEFATO).toContain("form-action 'none'");
  });

  it("documento completo, fragmento e svg ganham CSP no head", () => {
    const completo = documentoArtefato("<html><head><title>x</title></head><body><script>1</script></body></html>");
    expect(completo).toContain('http-equiv="Content-Security-Policy"');
    expect(completo.indexOf("Content-Security-Policy")).toBeLessThan(completo.indexOf("<title>"));

    const semHead = documentoArtefato("<html><body>oi</body></html>");
    expect(semHead).toContain("Content-Security-Policy");

    const fragmento = documentoArtefato("<button>oi</button>");
    expect(fragmento).toContain("Content-Security-Policy");
    expect(fragmento).toContain("<button>oi</button>");

    const svg = documentoArtefato("<svg><circle r='4'/></svg>", "svg");
    expect(svg).toContain("Content-Security-Policy");
    expect(svg).toContain("<circle");
  });

  it("click-to-run: iframe só existe depois do clique (fonte do componente)", () => {
    const jsx = ler("./artefato.jsx");
    expect(jsx).not.toContain("allow-same-origin");
    expect(jsx).toContain("sandbox={SANDBOX_ARTEFATO}");
    expect(jsx).toContain("const [rodando, setRodando] = useState(false)");
    expect(jsx).toContain("Executar artefato");
    // o quadro (iframe) só é montado no ramo rodando/expandido
    expect(jsx).toContain(") : rodando ? (");
    expect(jsx).toContain("expandido && rodando");
  });
});

/* ------------------------------------------------------ token fora da URL */

describe("token de e-mail fora da URL", () => {
  it("remove tokens do hash estilo Supabase e preserva a rota", () => {
    expect(urlSemSegredos("https://app.exemplo/#/login?confirmado=1&access_token=AAA&refresh_token=BBB"))
      .toBe("https://app.exemplo/#/login?confirmado=1");
    expect(urlSemSegredos("https://app.exemplo/#access_token=AAA&refresh_token=BBB&type=recovery"))
      .toBe("https://app.exemplo/#/");
  });

  it("remove token_hash/code da query e hash duplo de recuperação", () => {
    expect(urlSemSegredos("https://app.exemplo/skynetchat/?token_hash=XYZ&type=email#/login"))
      .toBe("https://app.exemplo/skynetchat/#/login");
    expect(urlSemSegredos("https://app.exemplo/#/reset-password#access_token=AAA&refresh_token=BBB"))
      .toBe("https://app.exemplo/#/reset-password");
    expect(urlSemSegredos("https://app.exemplo/?code=PKCE123#/"))
      .toBe("https://app.exemplo/#/");
  });

  it("não mexe em URL limpa", () => {
    expect(urlSemSegredos("https://app.exemplo/#/login?confirmado=1"))
      .toBe("https://app.exemplo/#/login?confirmado=1");
  });

  it("redirect de e-mail respeita subpath (Pages)", () => {
    expect(baseDoApp("https://mlk010173.github.io", "/skynetchat/")).toBe("https://mlk010173.github.io/skynetchat/");
    expect(baseDoApp("https://mlk010173.github.io", "/skynetchat/index.html")).toBe("https://mlk010173.github.io/skynetchat/");
    expect(baseDoApp("https://skynetchat-xi.vercel.app", "/")).toBe("https://skynetchat-xi.vercel.app/");
  });

  it("auth limpa a URL antes de qualquer await do setSession", () => {
    const jsx = ler("./auth.jsx");
    const limpa = jsx.indexOf("history.replaceState(null, \"\", limpa)");
    const setSession = jsx.indexOf("supabase.auth.setSession");
    expect(limpa).toBeGreaterThan(-1);
    expect(setSession).toBeGreaterThan(limpa);
  });
});

/* ------------------------------------------- memória por usuário + logout */

describe("memória local por usuário", () => {
  it("conta B não herda memória/arquivo/prompts da conta A; logout apaga", async () => {
    const dono = await import("./dono-local.js");
    const memoria = await import("./memoria.js");
    const historico = await import("./historico.js");
    const prompts = await import("./prompts.js");

    dono.definirDonoLocal("usuario-a");
    memoria.lembrar("segredo da conta A");
    historico.guardarDossie("pesquisa A", { titulo: "Dossiê A", itens: [{ titulo: "t", url: "https://x" }] });
    prompts.salvarPrompt("prompt A", "texto do prompt A");
    expect(memoria.memoriaParaPrompt()).toContain("segredo da conta A");

    dono.definirDonoLocal("usuario-b");
    expect(memoria.lerMemoria()).toEqual([]);
    expect(memoria.memoriaParaPrompt()).toBe("");
    expect(historico.lerArquivo()).toEqual([]);
    expect(prompts.lerPrompts()).toEqual([]);

    // logout da conta A apaga as chaves dela de verdade
    memoria.limparMemoriaDoUsuario("usuario-a");
    historico.limparArquivoDoUsuario("usuario-a");
    prompts.limparPromptsDoUsuario("usuario-a");
    dono.definirDonoLocal("usuario-a");
    expect(memoria.lerMemoria()).toEqual([]);
    expect(historico.lerArquivo()).toEqual([]);
    expect(prompts.lerPrompts()).toEqual([]);
  });

  it("legado sem dono é apagado, nunca migrado para quem logar", async () => {
    globalThis.localStorage.setItem(
      "skynet.agente.memoria.v1",
      JSON.stringify([{ id: "1", texto: "memória de dono desconhecido", quando: "" }]),
    );
    const dono = await import("./dono-local.js");
    const memoria = await import("./memoria.js");
    dono.definirDonoLocal("usuario-novo");
    expect(memoria.lerMemoria()).toEqual([]);
    expect(globalThis.localStorage.getItem("skynet.agente.memoria.v1")).toBeNull();
  });

  it("sem consentimento, memória não grava (enforcement)", async () => {
    globalThis.localStorage.removeItem("skynet.consentimento.v1");
    const dono = await import("./dono-local.js");
    const memoria = await import("./memoria.js");
    dono.definirDonoLocal("usuario-a");
    memoria.lembrar("não pode gravar sem aceite");
    expect(memoria.lerMemoria()).toEqual([]);
  });
});

/* ------------------------------------------------------- loading com catch */

describe("loading nunca fica eterno", () => {
  it("api() e codeAuth() têm catch e devolvem {ok:false} (fonte)", () => {
    const lib = ler("./lib.js");
    expect(lib).toContain("export async function api(path, opts = {}) {\n  try {");
    expect(lib).toContain("export async function codeAuth(action, payload = {}, token = null) {\n  try {");
    expect(lib).toContain('return { ok: false, error: msg, erro: msg };');
  });

  it("login/cadastro/recuperação/excluir liberam busy no finally", () => {
    for (const pagina of ["./pages/Login.jsx", "./pages/SignUp.jsx", "./pages/Recovery.jsx", "./pages/ResetPassword.jsx"]) {
      expect(ler(pagina), pagina).toContain("finally { setBusy(false); }");
    }
    expect(ler("./pages/Account.jsx")).toContain("catch { d = { ok: false");
  });
});

/* ------------------------------------------------------------- scroll */

describe("scroll das 7 páginas internas", () => {
  it("layout.css dá rolagem própria às 7 páginas", () => {
    const css = ler("./layout.css");
    for (const classe of [".arquivo-pagina", ".wg-shell", ".tela-permissoes", ".sbx", ".lem-page", ".dev-page", ".pc-page"]) {
      expect(css, classe).toContain(classe);
    }
    const bloco = css.slice(css.indexOf(".arquivo-pagina, .wg-shell"));
    expect(bloco).toContain("height: 100dvh");
    expect(bloco).toContain("overflow-y: auto");
  });
});
