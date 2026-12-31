import { describe, expect, it, vi } from "vitest";
import {
  atualizarConversa,
  buscarMensagensConversa,
  CHAVE_CONVERSA_ATIVA,
  criarControleGeracao,
  deveRestaurarConversa,
  ehUuid,
  excluirConversa,
  guardarConversaAtiva,
  idDaConta,
  lerConversaAtiva,
  limparConversaAtiva,
  mensagensDoHistorico,
  normalizarConversas,
  organizarConversas,
  pastasDasConversas,
  tituloDaConversa,
} from "./conversas.js";
// Consentimento: estes testes simulam usuario que ACEITOU preferencias/analiticos
// (sem aceite, gravarLocal barra a gravacao - ver consentimento.test.js).
const ACEITE = JSON.stringify({ versao: 2, categorias: { essenciais: true, preferencias: true, analiticos: true, marketing: false }, decididoEm: new Date().toISOString(), expiraEm: new Date(Date.now() + 864e5).toISOString(), registro: [] });
globalThis.localStorage = { _m: new Map([["skynet.consentimento.v1", ACEITE]]), get length() { return this._m.size; }, key(i) { return [...this._m.keys()][i] ?? null; }, getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };


const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

describe("tituloDaConversa", () => {
  it("usa o title real do backend (não o campo titulo inexistente)", () => {
    expect(tituloDaConversa({ id: ID1, title: "  Plano   de estudos " })).toBe("Plano de estudos");
  });

  it("desambigua o genérico repetido 'Nova conversa' com data/hora", () => {
    const a = tituloDaConversa({ id: ID1, title: "Nova conversa", updated_at: "2026-12-31T01:09:00" });
    const b = tituloDaConversa({ id: ID2, title: "Nova conversa", updated_at: "2026-12-31T02:30:00" });
    expect(a).toBe("Nova conversa · 31/12 01:09");
    expect(b).toBe("Nova conversa · 31/12 02:30");
    expect(a).not.toBe(b);
  });

  it("sem data, desambigua pelo começo do id; sem nada, não inventa", () => {
    expect(tituloDaConversa({ id: ID1, title: "" })).toBe("Nova conversa · #11111111");
    expect(tituloDaConversa({ title: null })).toBe("Nova conversa");
    expect(tituloDaConversa(null)).toBe("Nova conversa");
  });
});

describe("normalizarConversas", () => {
  it("lê o contrato conversations/title e descarta inválidos e duplicatas", () => {
    const itens = normalizarConversas({
      ok: true,
      conversations: [
        { id: ID1, title: "Oi", updated_at: "2026-12-31T01:00:00Z" },
        { id: ID1, title: "duplicada", updated_at: "2026-12-31T02:00:00Z" },
        { id: "nao-uuid", title: "quebrada" },
        { id: ID2, title: "Nova conversa", updated_at: "2026-12-30T10:15:00" },
      ],
    });
    expect(itens.map((i) => i.id)).toEqual([ID1, ID2]);
    expect(itens[0].title).toBe("Oi");
    expect(itens[1].title).toContain("30/12 10:15");
  });

  it("aceita o nome antigo conversas e resposta vazia/quebrada", () => {
    expect(normalizarConversas({ conversas: [{ id: ID1, title: "A" }] })).toHaveLength(1);
    expect(normalizarConversas(null)).toEqual([]);
    expect(normalizarConversas({ ok: false })).toEqual([]);
  });
});

describe("mensagensDoHistorico", () => {
  it("mapeia role/content/payload e ignora papéis estranhos", () => {
    const msgs = mensagensDoHistorico([
      { role: "user", content: "oi", created_at: "2026-12-31T01:00:00Z" },
      { role: "assistant", content: "olá", payload: { quadro: { tipo: "clima", dados: { temp: 30 } } } },
      { role: "system", content: "segredo" },
      null,
    ]);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ role: "user", text: "oi" });
    expect(msgs[1].clima).toEqual({ temp: 30 });
    expect(mensagensDoHistorico("nada")).toEqual([]);
  });

  it("eco JSON de ferramenta no histórico vira nota honesta, não JSON bruto", () => {
    const msgs = mensagensDoHistorico([
      { role: "assistant", content: '{"acao": "buscar", "consulta": "último jogo"}', created_at: "2026-12-31T01:00:00Z" },
      { role: "assistant", content: '{"cidade":"Vitória","temp":30}', created_at: "2026-12-31T01:01:00Z" },
    ]);
    expect(msgs[0].text).not.toContain("{");
    expect(msgs[0].incompleto).toBe(true);
    expect(msgs[1].text).toBe('{"cidade":"Vitória","temp":30}');
  });
});

describe("buscarMensagensConversa", () => {
  // fake mínimo do query builder do supabase-js (thenable encadeável)
  function clienteFalso({ mensagens = [], erroMensagens = null, conversa = null } = {}) {
    const consultas = [];
    return {
      consultas,
      from(tabela) {
        const q = {
          tabela, colunas: null,
          select(c) { q.colunas = c; consultas.push(q); return q; },
          eq() { return q; },
          order() { return q; },
          limit() { return q; },
          maybeSingle: async () => ({ data: conversa, error: null }),
          then(resolve) {
            resolve(tabela === "messages"
              ? { data: mensagens, error: erroMensagens }
              : { data: conversa ? [conversa] : [], error: null });
          },
        };
        return q;
      },
    };
  }

  it("caminho principal: api com id+payload, sem tocar na leitura direta", async () => {
    const cliente = clienteFalso();
    const r = await buscarMensagensConversa(ID1, {
      chamarApi: async () => ({ ok: true, messages: [{ id: ID2, role: "user", content: "oi", payload: {} }] }),
      cliente,
    });
    expect(r).toMatchObject({ ok: true, via: "api" });
    expect(r.mensagens[0].id).toBe(ID2); // id presente p/ casar replay message_id
    expect(cliente.consultas).toHaveLength(0);
  });

  it("api 500 (coluna payload inexistente na função antiga) abre pela RLS, com id e sem payload", async () => {
    const cliente = clienteFalso({
      mensagens: [{ id: ID2, role: "assistant", content: "resposta", created_at: "2026-12-31T01:00:00Z" }],
    });
    const r = await buscarMensagensConversa(ID1, {
      chamarApi: async () => ({ ok: false, error: "Falha ao carregar mensagens." }),
      cliente,
    });
    expect(r).toMatchObject({ ok: true, via: "rls" });
    expect(r.mensagens[0]).toMatchObject({ id: ID2, text: "resposta" });
    expect(cliente.consultas[0].colunas).toBe("id, role, content, created_at");
    expect(cliente.consultas[0].colunas).not.toContain("payload");
  });

  it("conversa vazia existente abre vazia; inexistente não finge abertura", async () => {
    const api500 = async () => ({ ok: false, error: "Falha ao carregar mensagens." });
    await expect(buscarMensagensConversa(ID1, {
      chamarApi: api500, cliente: clienteFalso({ mensagens: [], conversa: { id: ID1 } }),
    })).resolves.toMatchObject({ ok: true, mensagens: [] });
    await expect(buscarMensagensConversa(ID1, {
      chamarApi: async () => ({ ok: false, error: "Conversa não encontrada." }),
      cliente: clienteFalso(),
    })).resolves.toMatchObject({ ok: false, motivo: "nao-encontrada" });
  });

  it("sem rede nos dois caminhos declara rede, não conversa vazia", async () => {
    const r = await buscarMensagensConversa(ID1, {
      chamarApi: async () => { throw new Error("offline"); },
      cliente: clienteFalso({ erroMensagens: { message: "offline" } }),
    });
    expect(r).toMatchObject({ ok: false, motivo: "rede" });
  });
});

describe("excluirConversa", () => {
  it("chama DELETE conversations?id= uma vez e confirma", async () => {
    const api = vi.fn(async () => ({ ok: true }));
    await expect(excluirConversa(ID1, api)).resolves.toEqual({ ok: true });
    expect(api).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledWith(`conversations?id=${ID1}`, { method: "DELETE" });
  });

  it("id inválido nunca vira requisição", async () => {
    const api = vi.fn(async () => ({ ok: true }));
    const r = await excluirConversa("apagar-tudo", api);
    expect(r.ok).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it("erro do servidor e queda de rede voltam legíveis, sem fingir exclusão", async () => {
    await expect(excluirConversa(ID1, async () => ({ ok: false, error: "Conversa não encontrada." })))
      .resolves.toEqual({ ok: false, erro: "Conversa não encontrada." });
    const r = await excluirConversa(ID1, async () => { throw new Error("offline"); });
    expect(r.ok).toBe(false);
    expect(r.erro).toContain("continua salva");
  });
});

describe("conversa ativa (reload)", () => {
  function storageFalso() {
    const mapa = new Map();
    return {
      getItem: (k) => mapa.get(k) ?? null,
      setItem: (k, v) => mapa.set(k, v),
      removeItem: (k) => mapa.delete(k),
      mapa,
    };
  }

  it("guarda, lê e limpa só uuid válido", () => {
    const s = storageFalso();
    expect(guardarConversaAtiva(ID1, s)).toBe(true);
    expect(s.mapa.get(CHAVE_CONVERSA_ATIVA)).toBe(ID1);
    expect(lerConversaAtiva(s)).toBe(ID1);
    expect(guardarConversaAtiva("lixo", s)).toBe(false);
    expect(lerConversaAtiva(s)).toBeNull();
    guardarConversaAtiva(ID2, s);
    limparConversaAtiva(s);
    expect(lerConversaAtiva(s)).toBeNull();
  });

  it("storage que lança não quebra o chat", () => {
    const s = { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); }, removeItem() { throw new Error("x"); } };
    expect(lerConversaAtiva(s)).toBeNull();
    expect(guardarConversaAtiva(ID1, s)).toBe(false);
    expect(() => limparConversaAtiva(s)).not.toThrow();
  });

  it("restaura só logado, tela vazia e sem geração em curso", () => {
    const base = { logado: true, idGuardado: ID1, totalMensagens: 0, gerando: false };
    expect(deveRestaurarConversa(base)).toBe(true);
    expect(deveRestaurarConversa({ ...base, logado: false })).toBe(false);
    expect(deveRestaurarConversa({ ...base, totalMensagens: 3 })).toBe(false);
    expect(deveRestaurarConversa({ ...base, gerando: true })).toBe(false);
    expect(deveRestaurarConversa({ ...base, idGuardado: "—" })).toBe(false);
  });
});

describe("idDaConta", () => {
  it("devolve o id real de usuario ou sessão, nunca '—'", () => {
    expect(idDaConta({ id: ID1 }, null)).toBe(ID1);
    expect(idDaConta(null, { user: { id: ID2 } })).toBe(ID2);
    expect(idDaConta(null, null)).toBeNull();
    expect(idDaConta({ id: "  " }, {})).toBeNull();
  });
});

describe("criarControleGeracao", () => {
  it("só a geração atual desliga o estado; a antiga cancelada não apaga o parar da nova", () => {
    const c = criarControleGeracao();
    const antiga = c.iniciar();
    c.invalidar(); // parar
    const nova = c.iniciar(); // envio logo em seguida
    expect(c.ehAtual(antiga)).toBe(false);
    expect(c.ehAtual(nova)).toBe(true);
  });

  it("ehUuid valida o formato", () => {
    expect(ehUuid(ID1)).toBe(true);
    expect(ehUuid("—")).toBe(false);
    expect(ehUuid(null)).toBe(false);
  });
});

describe("organização de conversas (fixar/arquivar/pastas/renomear)", () => {
  const convs = () => normalizarConversas({
    conversations: [
      { id: ID1, title: "A", updated_at: "2026-12-31T10:00:00Z", fixada: false, arquivada: false, pasta: "Trabalho" },
      { id: ID2, title: "B", updated_at: "2026-12-30T10:00:00Z", fixada: true, arquivada: false, pasta: null },
      { id: "33333333-3333-4333-8333-333333333333", title: "C", updated_at: "2026-12-31T12:00:00Z", fixada: false, arquivada: true, pasta: "Trabalho" },
    ],
  });

  it("normaliza fixada/arquivada/pasta do contrato", () => {
    const [a, b] = convs();
    expect(a).toMatchObject({ fixada: false, arquivada: false, pasta: "Trabalho" });
    expect(b.fixada).toBe(true);
    expect(pastasDasConversas(convs())).toEqual(["Trabalho"]);
  });

  it("visão principal esconde arquivadas e põe fixadas primeiro", () => {
    expect(organizarConversas(convs()).map((c) => c.title)).toEqual(["B", "A"]);
    expect(organizarConversas(convs(), { visao: "arquivadas" }).map((c) => c.title)).toEqual(["C"]);
    expect(organizarConversas(convs(), { visao: "fixadas" }).map((c) => c.title)).toEqual(["B"]);
    expect(organizarConversas(convs(), { pasta: "Trabalho" }).map((c) => c.title)).toEqual(["A"]);
  });

  it("atualizarConversa manda PATCH e só confirma com ok do servidor", async () => {
    const chamadas = [];
    const api = async (path, opts) => {
      chamadas.push([path, opts]);
      return { ok: true, conversation: { id: ID1, title: "A", fixada: true, arquivada: false, pasta: null } };
    };
    const r = await atualizarConversa(ID1, { fixada: true }, api);
    expect(r.ok).toBe(true);
    expect(r.conversa.fixada).toBe(true);
    expect(chamadas[0][0]).toContain(`conversations?id=${ID1}`);
    expect(chamadas[0][1]).toMatchObject({ method: "PATCH", body: { fixada: true } });

    const erro = await atualizarConversa(ID1, { pasta: "X" }, async () => ({ ok: false, error: "migration pendente" }));
    expect(erro).toEqual({ ok: false, erro: "migration pendente" });
    expect((await atualizarConversa("lixo", { fixada: true }, api)).ok).toBe(false);
    expect((await atualizarConversa(ID1, { title: "  " }, api)).ok).toBe(false);
  });

  it("anexos do payload voltam no histórico", () => {
    const msgs = mensagensDoHistorico([
      { role: "user", content: "olha", payload: { anexos: [{ nome: "p.png", tipo: "image/png", tamanho: 3, url: "data:image/png;base64,AA==" }] } },
    ]);
    expect(msgs[0].anexos).toEqual([{ nome: "p.png", tipo: "image/png", tamanho: 3, url: "data:image/png;base64,AA==" }]);
  });
});

describe("mensagensDoHistorico: widgets no chat", () => {
  it("quadro conversor/relógio persistido volta como widgetChat na abertura", () => {
    const msgs = mensagensDoHistorico([
      { role: "assistant", content: "cotação", payload: { quadro: { tipo: "conversor", dados: { de: "USD", para: "BRL", valor: 100, taxa: 5.5, resultado: 550 } } } },
      { role: "assistant", content: "hora", payload: { quadro: { tipo: "relogio", dados: { timestamp: 1798750445000, fuso: "America/Sao_Paulo" } } } },
      { role: "assistant", content: "outro", payload: { quadro: { tipo: "desconhecido", dados: {} } } },
    ]);
    expect(msgs[0].widgetChat).toEqual({ tipo: "conversor", dados: { de: "USD", para: "BRL", valor: 100, taxa: 5.5, resultado: 550 } });
    expect(msgs[1].widgetChat.tipo).toBe("relogio");
    expect(msgs[2].widgetChat).toBeUndefined();
  });
});
