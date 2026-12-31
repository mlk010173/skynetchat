// Teste AO VIVO de cada conector público ativo: chamada real, resposta real.
// Manual (exige rede), fora das suítes automáticas — igual a tests/*.local.
// Uso: node scripts/testar-conectores-publicos.mjs
// Sai com código 1 se algum adaptador falhar (para não marcar ativo no escuro).
import { CONECTORES_PUBLICOS, executarConector } from "../supabase/functions/_shared/conectores-publicos.ts";

let falhas = 0;
for (const c of CONECTORES_PUBLICOS) {
  const r = await executarConector(c.id, c.exemplo);
  if (r.ok) {
    console.log(`OK   ${c.id} — ${r.resumo}${r.itens?.length ? ` | 1º: ${r.itens[0].titulo}` : ""}`);
  } else {
    falhas++;
    console.log(`FALHA ${c.id} — ${r.erro}${r.statusUpstream ? ` (HTTP ${r.statusUpstream})` : ""}`);
  }
}
console.log(`\n${CONECTORES_PUBLICOS.length - falhas}/${CONECTORES_PUBLICOS.length} conectores públicos responderam de verdade.`);
process.exit(falhas ? 1 : 0);
