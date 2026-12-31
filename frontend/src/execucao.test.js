import { describe, expect, it } from "vitest";
import {
  cancelarPassos,
  ferramentasUsadas,
  mesclarFontes,
  modeloUsadoDe,
  normalizarFontes,
  progressoExecucao,
  tentativasDe,
  textoLegivel,
} from "./execucao.js";

describe("modelo usado", () => {
  it("extrai o modelo real dos eventos do servidor", () => {
    expect(modeloUsadoDe({ tipo: "modelo", modelo: "nvidia/nemotron-3.5-bolt-e4b" }))
      .toBe("nvidia/nemotron-3.5-bolt-e4b");
    expect(modeloUsadoDe({ model: "qwen/qwen4-35b-a3b" })).toBe("qwen/qwen4-35b-a3b");
    expect(modeloUsadoDe({ response: { model: "x/y" } })).toBe("x/y");
  });

  it("auto/melhor são pedidos, não modelo usado: devolve null", () => {
    expect(modeloUsadoDe({ modelo: "auto" })).toBeNull();
    expect(modeloUsadoDe({ model: "melhor" }, null, undefined)).toBeNull();
    // a primeira fonte real vence, placeholders são pulados
    expect(modeloUsadoDe({ modelo: "auto" }, { modelo: "a/b" })).toBe("a/b");
  });

  it("tentativas do roteador são limpas e limitadas", () => {
    expect(tentativasDe({ tentativas: ["a/b:ok", "", null] })).toEqual(["a/b:ok"]);
    expect(tentativasDe(null)).toEqual([]);
  });
});

describe("progresso e ferramentas", () => {
  const passos = [
    { ferramenta: "web_pesquisar", estado: "concluida" },
    { ferramenta: "abrir", estado: "executando" },
    { ferramenta: "web_pesquisar", estado: "executando" },
  ];

  it("percentual só com etapas contáveis; sem etapas é indeterminado", () => {
    expect(progressoExecucao(passos).percentual).toBe(33);
    expect(progressoExecucao(passos).executando).toBe(true);
    expect(progressoExecucao([]).percentual).toBeNull();
    expect(progressoExecucao([]).rotulo).toMatch(/aguardando/);
    expect(progressoExecucao([{ estado: "concluida" }]).rotulo).toMatch(/1 etapa/);
  });

  it("ferramentas usadas são únicas e na ordem", () => {
    expect(ferramentasUsadas(passos)).toEqual(["web_pesquisar", "abrir"]);
    expect(ferramentasUsadas(null)).toEqual([]);
  });

  it("cancelar marca só o que estava executando", () => {
    const depois = cancelarPassos(passos);
    expect(depois.map((p) => p.estado)).toEqual(["concluida", "cancelada", "cancelada"]);
    expect(passos[1].estado).toBe("executando"); // original intacto
  });
});

describe("fontes", () => {
  it("normaliza os dois formatos reais e deduplica por URL", () => {
    const fontes = normalizarFontes([
      { titulo: "Fonte A", url: "https://www.exemplo.com/a" },
      { indice: 7, url: "https://noticias.com/b", titulo: "Fonte B", dominio: "noticias.com" },
      { titulo: "repetida", url: "https://www.exemplo.com/a" },
      { titulo: "sem url" },
    ]);
    expect(fontes).toHaveLength(2);
    expect(fontes[0]).toMatchObject({ indice: 1, dominio: "exemplo.com", titulo: "Fonte A" });
    expect(fontes[1].indice).toBe(2); // reindexa, não confia no índice antigo
    expect(fontes[0].favicon).toContain("exemplo.com");
  });

  it("mesclar mantém ordem e não duplica", () => {
    const atuais = normalizarFontes([{ url: "https://a.com/1", titulo: "A" }]);
    const mescladas = mesclarFontes(atuais, [
      { url: "https://a.com/1", titulo: "A de novo" },
      { url: "https://b.com/2", titulo: "B" },
    ]);
    expect(mescladas.map((f) => f.titulo)).toEqual(["A", "B"]);
  });
});

describe("frente A: progresso com erro e JSON bruto", () => {
  it("divisão por zero: 1 etapa com erro não é 100% concluída", () => {
    const prog = progressoExecucao([{ ferramenta: "calcular", estado: "falhou" }]);
    expect(prog.percentual).toBe(99);
    expect(prog.feitas).toBe(0);
    expect(prog.falharam).toBe(1);
    expect(prog.concluido).toBe(false);
    expect(prog.rotulo).toContain("0 concluídas");
    expect(prog.rotulo).toContain("1 com erro");
  });

  it("100% só quando tudo concluiu e nada executa", () => {
    expect(progressoExecucao([{ estado: "concluida" }]).percentual).toBe(100);
    expect(progressoExecucao([
      { estado: "concluida" }, { estado: "executando" },
    ]).percentual).toBe(50);
    expect(progressoExecucao([
      { estado: "concluida" }, { estado: "cancelada" },
    ]).percentual).toBe(99);
  });

  it("textoLegivel esconde JSON bruto e extrai campo humano", () => {
    expect(textoLegivel('{"consulta":"dólar hoje"}')).toBe("dólar hoje");
    expect(textoLegivel('{"acao":"pesquisar","payload":{"x":1}}')).toBe("");
    expect(textoLegivel('[{"a":1}]')).toBe("");
    expect(textoLegivel({ consulta: "x" })).toBe("");
    expect(textoLegivel("texto normal {com chaves}")).toBe("texto normal {com chaves}");
    expect(textoLegivel(null)).toBe("");
    // reconciliação Activity UI: aninhado, truncado, cerca e embutido
    expect(textoLegivel('{"name":"calcular","arguments":{"expressao":"10/0"}}')).toBe("10/0");
    expect(textoLegivel('{"acao":"buscar","consulta":"último jogo')).toBe("último jogo");
    expect(textoLegivel('```json\n{"consulta":"dólar hoje"}\n```')).toBe("dólar hoje");
    expect(textoLegivel('Vou pesquisar {"consulta":"dólar hoje"} agora')).toBe("Vou pesquisar dólar hoje agora");
    expect(textoLegivel('{"name":"calcular","arguments":{"expressao":"10/0"')).toBe("10/0");
  });
});
