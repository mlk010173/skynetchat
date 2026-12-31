import { describe, expect, it } from "vitest";
import {
  classificarErroImagem,
  classificarErroVideo,
  corpoImagemNvidia,
  corpoVideoCosmos,
  dimensoesFlux2,
  formatoDeBase64,
  formatoDeContentType,
  MODELOS_IMAGEM,
  prepararPrompt,
  resolucaoCosmos,
  validarArtefatoImagem,
  validarVideoBase64,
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

describe("honestidade de mídia: artefato conferido pelo conteúdo", () => {
  const b64 = (bytes) => {
    const buf = new Uint8Array(1500);
    buf.set(bytes);
    return Buffer.from(buf).toString("base64");
  };
  const jpeg = b64([0xff, 0xd8, 0xff, 0xe0]);
  const png = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mp4 = b64([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]); // ....ftyp

  it("formato sai dos magic bytes, não do alegado", () => {
    expect(formatoDeBase64(jpeg)).toBe("jpeg");
    expect(formatoDeBase64(png)).toBe("png");
    expect(formatoDeBase64(mp4)).toBe("mp4");
    expect(formatoDeBase64(b64([1, 2, 3, 4]))).toBe(null);
    expect(formatoDeContentType("image/png")).toBe("png");
    expect(formatoDeContentType("image/webp")).toBe("webp");
  });

  it("imagem filtrada ou placeholder não é sucesso; PNG não vira jpeg", () => {
    const filtrada = validarArtefatoImagem({
      artifacts: [{ base64: jpeg, finishReason: "CONTENT_FILTERED" }],
    });
    expect(filtrada.ok).toBe(false);
    expect(filtrada.codigo).toBe("conteudo_filtrado");

    expect(validarArtefatoImagem({ artifacts: [{ base64: "aGVsbG8=" }] }).ok).toBe(false);
    expect(validarArtefatoImagem({}).codigo).toBe("resposta_sem_imagem");
    expect(validarArtefatoImagem({ artifacts: [{ base64: mp4 }] }).ok).toBe(false);

    const boa = validarArtefatoImagem({
      artifacts: [{ base64: png, finishReason: "SUCCESS", seed: 42 }],
    });
    expect(boa).toMatchObject({ ok: true, formato: "png", seed: 42 });
  });

  it("vídeo só é vídeo se for MP4 de verdade", () => {
    expect(validarVideoBase64(mp4)).toBe(true);
    expect(validarVideoBase64(jpeg)).toBe(false);
    expect(validarVideoBase64("x".repeat(5000))).toBe(false);
    expect(validarVideoBase64(null)).toBe(false);
  });

  it("erros de imagem/vídeo classificados sem fingir sucesso", () => {
    expect(classificarErroImagem(404).codigo).toBe("endpoint_nao_provisionado");
    expect(classificarErroImagem(401).status).toBe(503);
    expect(classificarErroImagem(422).status).toBe(422);
    expect(classificarErroImagem(429).status).toBe(429);
    expect(classificarErroImagem(500).status).toBe(502);
    expect(classificarErroVideo(400).status).toBe(422);
    expect(classificarErroVideo(504).codigo).toBe("timeout_provedor");
  });
});
