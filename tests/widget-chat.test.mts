// Widgets no chat (conversor/relógio) + migração de modos legados no backend.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  pedidoConversao, quadroConversor, quadroRelogio, textoConversor, textoRelogio,
} from "../supabase/functions/_shared/widget-chat.ts";
import { normalizarModo } from "../supabase/functions/_shared/agent-core/modos.ts";

test("quadroConversor: resultado real da ferramenta moeda vira quadro estruturado", () => {
  const q = quadroConversor(
    { ok: true, de: "USD", para: "BRL", valor: 100, taxa: 5.4321, resultado: 543.21, atualizado: "Thu, 31 Dec 2026 00:00:01 +0000" },
    { de: "USD", para: "BRL", valor: 100 },
  );
  assert.equal(q?.tipo, "conversor");
  assert.deepEqual(q?.dados, {
    de: "USD", para: "BRL", valor: 100, taxa: 5.4321, resultado: 543.21,
    atualizado: "Thu, 31 Dec 2026 00:00:01 +0000", fonte: "open.er-api.com",
  });
  assert.match(textoConversor(q!), /100,00 USD = 543,21 BRL/);
});

test("quadroConversor: sem taxa válida não inventa cartão (null)", () => {
  assert.equal(quadroConversor({ ok: false, erro: "falha" }), null);
  assert.equal(quadroConversor({ ok: true, de: "USD", para: "BRL", taxa: 0 }), null);
  assert.equal(quadroConversor({ ok: true, de: "USD", para: "USD", taxa: 1 }), null);
  assert.equal(quadroConversor(null), null);
  // resultado ausente é calculado da taxa real, não inventado
  const q = quadroConversor({ ok: true, de: "eur", para: "brl", valor: 50, taxa: 6 });
  assert.equal(q?.dados.resultado, 300);
  assert.equal(q?.dados.atualizado, null);
});

test("quadroRelogio: instante real do servidor; inválido vira null", () => {
  const q = quadroRelogio({
    ok: true, iso_utc: "2026-12-31T20:54:05.000Z",
    sao_paulo: "quinta-feira, 31 de dezembro de 2026 às 17:54", timestamp: 1798750445000,
  });
  assert.equal(q?.tipo, "relogio");
  assert.equal(q?.dados.fuso, "America/Sao_Paulo");
  assert.equal(q?.dados.timestamp, 1798750445000);
  assert.match(textoRelogio(q!), /horário de Brasília/);
  assert.equal(quadroRelogio({ ok: true, iso_utc: "não é data" }), null);
  assert.equal(quadroRelogio({ ok: false }), null);
});

test("pedidoConversao: valor e par de moedas do pedido em pt-BR", () => {
  assert.deepEqual(pedidoConversao("converter 100 dólares para reais"), { de: "USD", para: "BRL", valor: 100 });
  assert.deepEqual(pedidoConversao("quanto é 50 euros em reais?"), { de: "EUR", para: "BRL", valor: 50 });
  assert.deepEqual(pedidoConversao("1.234,56 USD em BRL"), { de: "USD", para: "BRL", valor: 1234.56 });
  assert.deepEqual(pedidoConversao("cotação do dólar"), { de: "USD", para: "BRL", valor: 1 });
  assert.deepEqual(pedidoConversao("quanto vale o real em dólar"), { de: "BRL", para: "USD", valor: 1 });
  assert.equal(pedidoConversao("quanto é 2 + 2"), null);
  assert.equal(pedidoConversao("converter o arquivo para pdf"), null);
});

test("modos legados 4.0/4.5 migram no backend para leve/máximo", () => {
  assert.equal(normalizarModo("4.0"), "leve");
  assert.equal(normalizarModo("4.5"), "maximo");
  assert.equal(normalizarModo("4.5pro"), "maximo");
  assert.equal(normalizarModo("automatico"), "automatico");
});
