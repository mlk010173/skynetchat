import { describe, expect, it, vi } from "vitest";
import { criarCoalescedor } from "./coalescer.js";

function relogioFalso() {
  let proximo = 1;
  const timers = new Map();
  return {
    agendar: (fn) => { const id = proximo++; timers.set(id, fn); return id; },
    cancelar: (id) => timers.delete(id),
    disparar: () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); },
    get ativos() { return timers.size; },
  };
}

describe("coalescedor de deltas", () => {
  it("60 tokens viram 1 entrega por janela, sem perder texto nem ordem", () => {
    const relogio = relogioFalso();
    const entregues = [];
    const c = criarCoalescedor({ aoEntregar: (t) => entregues.push(t), ...relogio });
    for (let i = 0; i < 60; i++) c.empurrar(`t${i} `);
    expect(entregues).toEqual([]);
    expect(relogio.ativos).toBe(1); // um timer só, não 60
    relogio.disparar();
    expect(entregues).toHaveLength(1);
    expect(entregues[0]).toBe(Array.from({ length: 60 }, (_, i) => `t${i} `).join(""));
    expect(c.entregas).toBe(1);
  });

  it("flush entrega o resto na hora (fim do stream) e cancela o timer", () => {
    const relogio = relogioFalso();
    const entregues = [];
    const c = criarCoalescedor({ aoEntregar: (t) => entregues.push(t), ...relogio });
    c.empurrar("abc");
    expect(c.flush()).toBe("abc");
    expect(relogio.ativos).toBe(0);
    expect(c.flush()).toBe(""); // segundo flush não duplica
    expect(entregues).toEqual(["abc"]);
  });

  it("descartar limpa sem entregar; delta vazio não agenda", () => {
    const relogio = relogioFalso();
    const aoEntregar = vi.fn();
    const c = criarCoalescedor({ aoEntregar, ...relogio });
    c.empurrar("");
    expect(relogio.ativos).toBe(0);
    c.empurrar("x");
    c.descartar();
    relogio.disparar();
    expect(aoEntregar).not.toHaveBeenCalled();
    expect(c.pendente).toBe("");
  });
});
