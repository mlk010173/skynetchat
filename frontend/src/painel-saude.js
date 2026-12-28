// Transforma a resposta pública da função `status` em cartões legíveis para
// o painel dev. Função pura (testável): nenhum dado novo é inventado — campo
// ausente vira estado "desconhecido", nunca "online".

export const formatarMs = (ms) =>
  ms === null || ms === undefined || Number.isNaN(Number(ms)) ? "—" : `${Math.round(Number(ms))} ms`;

const NOMES_MOTOR = {
  "render-agente": "Agente no Render",
  "provedor-modelos": "Provedor de modelos (NVIDIA)",
  "gerador-imagem-nvidia": "Gerador de imagem (NVIDIA)",
  "fallback-imagem": "Fallback de imagem (Pollinations)",
};

const estadoLatencia = (ok, ms) => (!ok ? "falha" : Number(ms) > 3000 ? "alerta" : "ok");

/** @returns {{cartoes: Array, modelos: Array, uso: object|null, verificadoEm: string|null}} */
export function resumirStatus(dados, latenciaClienteMs = null) {
  if (!dados || dados.ok !== true) return { cartoes: [], modelos: [], uso: null, verificadoEm: null };
  const cartoes = [
    {
      id: "supabase",
      nome: "Supabase (banco + funções)",
      estado: dados.banco === "ok" ? "ok" : dados.banco ? "falha" : "desconhecido",
      detalhe: dados.banco === "ok" ? "banco respondeu" : `banco: ${dados.banco ?? "sem dado"}`,
      ms: dados.resposta_ms ?? null,
    },
    {
      id: "painel",
      nome: "Latência desta consulta",
      estado: latenciaClienteMs === null ? "desconhecido" : estadoLatencia(true, latenciaClienteMs),
      detalhe: "tempo do navegador até a função status",
      ms: latenciaClienteMs,
    },
  ];
  for (const item of Array.isArray(dados.integracoes) ? dados.integracoes : []) {
    cartoes.push({
      id: item.motor,
      nome: NOMES_MOTOR[item.motor] || item.motor,
      estado: estadoLatencia(item.ok === true, item.ms),
      detalhe: item.ok ? `HTTP ${item.status ?? "—"}` : (item.erro || `HTTP ${item.status ?? "sem resposta"}`),
      ms: item.ms ?? null,
    });
  }
  const medidos = dados.modelos?.medidos ?? 0;
  const saudaveis = dados.modelos?.saudaveis ?? 0;
  cartoes.push({
    id: "modelos",
    nome: "Modelos medidos",
    estado: !medidos ? "desconhecido" : saudaveis === medidos ? "ok" : saudaveis > 0 ? "alerta" : "falha",
    detalhe: medidos ? `${saudaveis} de ${medidos} fora de cooldown` : "nenhum modelo medido ainda",
    ms: null,
  });
  const chaves = dados.chaves && typeof dados.chaves === "object" ? dados.chaves : {};
  for (const [nome, presente] of Object.entries(chaves)) {
    cartoes.push({
      id: `chave-${nome}`,
      nome: `Secret ${nome}`,
      estado: presente ? "ok" : "alerta",
      detalhe: presente ? "configurada no backend" : "ausente — recurso dependente fica desligado",
      ms: null,
    });
  }
  const modelos = (Array.isArray(dados.modelos?.detalhe) ? dados.modelos.detalhe : []).map((m) => ({
    modelo: String(m.modelo ?? "?"),
    estado: m.ok ? "ok" : "alerta",
    detalhe: m.em_espera ? "em cooldown" : `${m.falhas ?? 0} falha(s) registradas`,
    ms: m.latencia_ms ?? m.ms ?? null,
  }));
  return { cartoes, modelos, uso: dados.uso_24h ?? null, verificadoEm: dados.verificado_em ?? null };
}
