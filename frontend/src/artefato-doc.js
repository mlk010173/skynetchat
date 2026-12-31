// Documento do artefato (HTML/SVG gerado pelo modelo) — parte pura/testável.
//
// Segurança (P0 XSS): o artefato NUNCA roda com allow-same-origin. Sem ele,
// o iframe tem origem opaca: script do artefato não alcança localStorage,
// cookies nem a sessão do app. A CSP abaixo ainda corta rede (connect-src
// 'none'), frames, objetos e envio de formulário para fora — o artefato é
// interface local, não um canal de exfiltração. E ele só roda após clique
// explícito (click-to-run em artefato.jsx), nunca durante o stream.

export const SANDBOX_ARTEFATO = "allow-scripts allow-forms allow-popups";

export const CSP_ARTEFATO =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob: https:; media-src data: blob: https:; font-src data: https:; " +
  "connect-src 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; " +
  "base-uri 'none'; form-action 'none'";

const META_CSP = `<meta http-equiv="Content-Security-Policy" content="${CSP_ARTEFATO}">`;
const BASE = '<base target="_blank">';

/** Monta o srcDoc do artefato com CSP sempre presente (primeira do head). */
export function documentoArtefato(html, linguagem = "html") {
  const bruto = String(html || "");
  if (linguagem === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8">${META_CSP}${BASE}<style>html,body{margin:0;height:100%;display:grid;place-items:center;background:#0b0b0c}svg{max-width:100%;max-height:100%}</style></head><body>${bruto}</body></html>`;
  }
  if (/<html[\s>]/i.test(bruto)) {
    if (/<head[^>]*>/i.test(bruto)) {
      // CSP entra primeiro no head: vale para o documento inteiro e
      // intersecta com qualquer CSP que o próprio artefato tente declarar.
      return bruto.replace(/<head([^>]*)>/i, `<head$1>${META_CSP}${BASE}`);
    }
    return bruto.replace(/<html([^>]*)>/i, `<html$1><head>${META_CSP}${BASE}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${META_CSP}${BASE}<meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;min-height:100%;font-family:system-ui,sans-serif;background:#0b0b0c;color:#f4f4f5}</style></head><body>${bruto}</body></html>`;
}
