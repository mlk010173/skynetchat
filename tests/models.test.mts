import { test } from "node:test";
import assert from "node:assert/strict";
import { chatModels, fallbackChain, nextModel, parseModels } from "../frontend/src/models.js";

test("SKYNET_MODELS é parseado corretamente (vírgulas e espaços)", () => {
  assert.deepEqual(
    parseModels("llama-3.3-70b-versatile , gpt-4o-mini ,  "),
    ["llama-3.3-70b-versatile", "gpt-4o-mini"],
  );
});

test("remove modelos sem chat e monta a cadeia de fallback", () => {
  const modelos = [
    "meta/llama-guard-4-12b",
    "openai/gpt-oss-20b",
    "nvidia/ising-calibration-1.5-31b",
  ];
  assert.deepEqual(chatModels(modelos), ["openai/gpt-oss-20b"]);
  assert.deepEqual(fallbackChain("openai/gpt-oss-20b", modelos), ["openai/gpt-oss-20b"]);
  assert.equal(nextModel("openai/gpt-oss-20b", modelos), null);
});
