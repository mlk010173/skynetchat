import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Prints mobile 2027-01-01 (frente 3): botões copiar/ouvir/regenerar
// quebrando letra a letra, dropdowns das Configurações desalinhados/largos
// e "aguardando a…" truncado no header. Contrato de CSS dessas correções.
const layout = readFileSync(new URL("./layout.css", import.meta.url), "utf8");
const dropdownCss = readFileSync(new URL("./components/Dropdown.css", import.meta.url), "utf8");
const settingsCss = readFileSync(new URL("./pages/Settings.css", import.meta.url), "utf8");
const settingsJsx = readFileSync(new URL("./pages/Settings.jsx", import.meta.url), "utf8");

describe("ações da mensagem não quebram letra a letra", () => {
  it("botão não encolhe e o rótulo nunca quebra (overflow-wrap herdado da bolha é anulado)", () => {
    const regra = layout.match(/\.acoes-msg button, \.bubble-actions > button \{([^}]*)\}/)?.[1] ?? "";
    expect(regra).toContain("flex: 0 0 auto");
    expect(regra).toContain("white-space: nowrap");
    expect(regra).toContain("overflow-wrap: normal");
    expect(regra).toContain("word-break: normal");
  });
  it("a fileira rola na horizontal em vez de espremer os botões", () => {
    const regra = layout.match(/\.acoes-msg \{\n([^}]*)\}/)?.[1] ?? "";
    expect(regra).toContain("flex-wrap: nowrap");
    expect(regra).toContain("overflow-x: auto");
    expect(regra).toContain("min-width: 0");
  });
});

describe("estado do header mobile não trunca feio", () => {
  it("teto antigo de 30vw/26vw saiu; sobra a largura real entre as laterais fixas", () => {
    expect(layout).not.toContain("max-width: 30vw");
    expect(layout).not.toContain("max-width: 26vw");
    expect(layout).toContain(".topbar-estado-movel { max-width: calc(100vw - 176px);");
  });
});

describe("dropdowns das Configurações alinhados e com largura consistente", () => {
  it("botão do dropdown preenche a largura que o pai der", () => {
    expect(dropdownCss).toMatch(/\.dd-botao \{\n(?:[^}]*\n)*?\s*flex: 1 1 auto; min-width: 0;/);
    expect(dropdownCss).toContain(".dd-valor { flex: 1 1 auto; min-width: 0;");
  });
  it("lista nunca passa da tela nem fica mais estreita que o botão", () => {
    expect(dropdownCss).toContain("min-width: 100%; width: max-content;");
    expect(dropdownCss).toContain("max-width: min(320px, calc(100vw - 24px));");
    expect(dropdownCss).not.toContain("min-width: min(280px, 86vw)");
  });
  it("Tema, Notificações e Inteligência usam a mesma coluna de controle", () => {
    expect(settingsJsx.match(/className="config-dd"/g)).toHaveLength(3);
    expect(settingsJsx.match(/className="config-linha"/g)).toHaveLength(3);
    expect(settingsCss).toContain(".config-dd { flex: 0 0 168px; width: 168px;");
    // lista alinhada à direita do controle, com a largura dele
    expect(settingsCss).toContain(".config-dd .dd-lista { left: auto; right: 0; width: 100%;");
  });
  it("título da seção trunca sozinho, contador/seta fixos à direita", () => {
    expect(dropdownCss).toContain(".secao-dd-topo > span:first-child {");
    expect(dropdownCss).toContain(".secao-dd-cont { flex: none;");
    expect(dropdownCss).toContain(".secao-dd-seta { flex: none;");
  });
  it("seção não corta a lista absoluta do dropdown, mas mantém os cantos arredondados", () => {
    const secao = dropdownCss.match(/^\.secao-dd \{([^}]*)\}/m)?.[1] ?? "";
    // overflow:hidden na seção cortava a .dd-lista na borda inferior
    expect(secao).not.toContain("overflow: hidden");
    expect(secao).toContain("border-radius: 18px");
    // cantos preservados sem clipping: raio no topo e no corpo da seção
    expect(dropdownCss).toContain("padding: 12px 16px; border: 0; border-radius: 17px;");
    expect(dropdownCss).toContain(".secao-dd-corpo { padding: 4px 10px 12px; display: flex; flex-direction: column; gap: 4px; border-radius: 0 0 17px 17px; }");
    // lista absoluta acima das seções seguintes ao transbordar a seção
    expect(dropdownCss).toContain("position: absolute; z-index: 90;");
  });
});

describe("controle desativado não parece ativo", () => {
  it("disabled perde cursor de clique e hover de ativo", () => {
    expect(layout).toContain("button:disabled, .dd-botao:disabled, .dd-opcao:disabled {");
    expect(layout).toContain("cursor: not-allowed;");
    expect(layout).toContain(".dd-opcao:disabled:hover { background: transparent; }");
  });
});
