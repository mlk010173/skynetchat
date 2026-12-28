import { describe, expect, it } from "vitest";
import {
  classificarErroVideo,
  corpoImagemNvidia,
  corpoVideoCosmos,
  dimensoesFlux2,
  MODELOS_IMAGEM,
  prepararPrompt,
  resolucaoCosmos,
} from "../../supabase/functions/_shared/midia-geracao.ts";

const ENUM_FLUX2 = [768, 832, 896, 960, 1024, 1088, 1152, 1216, 1280, 1344];

describe("prepararPrompt (prompt-imagem de verdade)", () => {
  it("enriquece contagem/cor/proibição em vez de mandar o prompt cru", () => {
    const p = prepararPrompt("um lobo com três olhos vermelhos, sem texto", { aspecto: "16:9" });
    expect(p.fallback).toBe(false);
    expect(p.final).toContain("Subject: um lobo com três olhos vermelhos, sem texto");
    expect(p.final).toContain("exactly three eyes");
    expect(p.final).toContain("16:9");
    expect(p.negativo).toContain("text");
    expect(p.atributos.length).toBeGreaterThan(0);
  });

  it("aspecto inválido cai para 1:1 sem quebrar", () => {
    expect(prepararPrompt("um gato", { aspecto: "banana" }).aspecto).toBe("1:1");
  });
});

describe("aspecto real no flux2", () => {
  it("mapeia cada aspecto para width/height do enum oficial NVIDIA", () => {
    expect(dimensoesFlux2("1:1")).toEqual({ width: 1024, height: 1024 });
    expect(dimensoesFlux2("16:9")).toEqual({ width: 1344, height: 768 });
    expect(dimensoesFlux2("9:16")).toEqual({ width: 768, height: 1344 });
    expect(dimensoesFlux2("4:3")).toEqual({ width: 1280, height: 960 });
    expect(dimensoesFlux2("3:4")).toEqual({ width: 960, height: 1280 });
    for (const a of ["1:1", "16:9", "9:16", "4:3", "3:4"]) {
      const d = dimensoesFlux2(a);
      expect(ENUM_FLUX2).toContain(d.width);
      expect(ENUM_FLUX2).toContain(d.height);
    }
  });

  it("payload flux2 leva prompt+width+height+steps (teto 4), sem campos fora do contrato", () => {
    const corpo = corpoImagemNvidia(MODELOS_IMAGEM.flux2, "prompt final", { aspecto: "9:16", qualidade: "alta" });
    expect(corpo).toEqual({ prompt: "prompt final", width: 768, height: 1344, steps: 4 });
    expect(corpoImagemNvidia(MODELOS_IMAGEM.flux2, "p", { steps: 99 }).steps).toBe(4);
    expect(corpoImagemNvidia(MODELOS_IMAGEM.flux2, "p", { steps: 2 }).steps).toBe(2);
  });

  it("outros modelos mantêm width/height/steps do aspecto", () => {
    const corpo = corpoImagemNvidia(MODELOS_IMAGEM.fluxdev, "p", { aspecto: "16:9", qualidade: "padrao" });
    expect(corpo).toEqual({ prompt: "p", width: 1280, height: 720, steps: 20 });
  });
});

describe("vídeo Cosmos3 Nano (contrato documentado, erro honesto)", () => {
  it("resolução segue o enum oficial", () => {
    expect(resolucaoCosmos("16:9", "720")).toBe("720_16_9");
    expect(resolucaoCosmos("9:16")).toBe("480_9_16");
    expect(resolucaoCosmos("banana", "999")).toBe("480_1_1");
  });

  it("payload text2video com limites documentados", () => {
    const corpo = corpoVideoCosmos("um drone sobrevoando a praia", {
      aspecto: "16:9", frames: 9999, fps: 999, steps: 999, negativo: "texto",
    });
    expect(corpo.model_mode).toBe("text2video");
    expect(corpo.resolution).toBe("480_16_9");
    expect(corpo.num_frames).toBe(189);
    expect(corpo.fps).toBe(60);
    expect(corpo.num_inference_steps).toBe(100);
    expect(corpo.negative_prompt).toBe("texto");
    const padrao = corpoVideoCosmos("p");
    expect(padrao).toMatchObject({ resolution: "480_16_9", num_frames: 49, fps: 24, num_inference_steps: 35 });
    expect(padrao.negative_prompt).toBeUndefined();
  });

  it("404 vira 'não provisionado' (503), nunca sucesso fingido", () => {
    const e = classificarErroVideo(404);
    expect(e.status).toBe(503);
    expect(e.codigo).toBe("endpoint_nao_provisionado");
    expect(e.mensagem).toContain("nenhum vídeo foi gerado");
    expect(classificarErroVideo(401).codigo).toBe("sem_acesso");
    expect(classificarErroVideo(422).status).toBe(422);
    expect(classificarErroVideo(500).status).toBe(502);
  });
});
