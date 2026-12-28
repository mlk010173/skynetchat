// Validador JSON Schema (subconjunto determinístico, sem dependências).
// Suporta: type (object/string/number/integer/boolean/array), required,
// properties, additionalProperties:false, enum, minLength/maxLength, pattern,
// minimum/maximum, items, minItems/maxItems. Erros em português, com caminho.

const tipoDe = (v) =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;

function confereTipo(esperado, valor) {
  if (esperado === "number") return typeof valor === "number" && Number.isFinite(valor);
  if (esperado === "integer") return Number.isInteger(valor);
  return tipoDe(valor) === esperado;
}

export function validarSchema(schema, valor, caminho = "") {
  const erros = [];
  if (!schema || typeof schema !== "object") return erros;
  const campo = caminho || "entrada";

  if (schema.anyOf && !schema.anyOf.some((sub) => validarSchema(sub, valor, caminho).length === 0)) {
    erros.push(schema.anyOfMensagem ?? `${campo}: nenhuma alternativa válida`);
    return erros;
  }
  if (schema.enum && !schema.enum.includes(valor)) {
    erros.push(`${campo}: valor fora do permitido (${schema.enum.join(", ")})`);
    return erros;
  }
  if (schema.type && !confereTipo(schema.type, valor)) {
    erros.push(`${campo}: esperado ${schema.type}, recebido ${tipoDe(valor)}`);
    return erros;
  }

  if (typeof valor === "string") {
    if (schema.minLength != null && valor.trim().length < schema.minLength) {
      erros.push(valor.trim() === "" ? `${campo} vazia` : `${campo}: curta demais (mínimo ${schema.minLength})`);
    }
    if (schema.maxLength != null && valor.length > schema.maxLength) {
      erros.push(`${campo}: longa demais (máximo ${schema.maxLength} caracteres)`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(valor)) {
      erros.push(`${campo}: formato inválido`);
    }
  }
  if (typeof valor === "number") {
    if (schema.minimum != null && valor < schema.minimum) erros.push(`${campo}: abaixo do mínimo ${schema.minimum}`);
    if (schema.maximum != null && valor > schema.maximum) erros.push(`${campo}: acima do máximo ${schema.maximum}`);
  }
  if (Array.isArray(valor)) {
    if (schema.minItems != null && valor.length < schema.minItems) erros.push(`${campo}: itens de menos (mínimo ${schema.minItems})`);
    if (schema.maxItems != null && valor.length > schema.maxItems) erros.push(`${campo}: itens demais (máximo ${schema.maxItems})`);
    if (schema.items) valor.forEach((item, i) => erros.push(...validarSchema(schema.items, item, `${campo}[${i}]`)));
  }
  if (valor && typeof valor === "object" && !Array.isArray(valor)) {
    for (const req of schema.required ?? []) {
      if (valor[req] === undefined || valor[req] === null) erros.push(`${req} vazia`);
    }
    const props = schema.properties ?? {};
    for (const [chave, sub] of Object.entries(props)) {
      if (valor[chave] !== undefined) erros.push(...validarSchema(sub, valor[chave], chave));
    }
    if (schema.additionalProperties === false) {
      for (const chave of Object.keys(valor)) {
        if (!(chave in props)) erros.push(`${chave}: campo não permitido`);
      }
    }
  }
  return erros;
}

/** Atalho: { ok, erros } para a entrada de uma ferramenta. */
export function validarEntrada(schema, args) {
  const erros = validarSchema(schema ?? { type: "object" }, args ?? {});
  return { ok: erros.length === 0, erros };
}
