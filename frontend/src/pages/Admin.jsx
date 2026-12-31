import { useEffect, useState } from "react";
import { getSession, contaAuth } from "../lib.js";
/** /admin — lista de contas (backend exige role=admin; normal recebe 403). */
export default function Admin() {
  const [estado, setEstado] = useState("carregando");
  const [contas, setContas] = useState([]);
  useEffect(() => { (async () => {
    const s = await getSession();
    const d = await contaAuth("admin-contas", {}, s?.access_token ?? null);
    if (d?.ok) { setContas(d.contas ?? []); setEstado("ok"); }
    else setEstado(d?.error || "Sem permissão de admin.");
  })(); }, []);
  return (<div className="auth-page"><main className="auth-main" style={{alignItems:"flex-start"}}>
    <section style={{width:"min(960px,94vw)",margin:"24px auto"}}>
      <h1>Painel ADM</h1>
      {estado !== "ok" ? <p>{estado}</p> : <>
        <p>{contas.length} conta(s) listadas</p>
        <div style={{overflowX:"auto"}}><table>
          <thead><tr><th>Apelido</th><th>Plano</th><th>Papel</th><th>Mensagens hoje</th><th>Visitas</th><th>Criada</th></tr></thead>
          <tbody>{contas.map((c) => (<tr key={c.id}>
            <td>{c.nickname || "—"}</td><td>{c.tier}</td><td>{c.role}</td>
            <td>{c.mensagensHoje ?? 0}</td><td>{c.visits ?? 0}</td>
            <td>{c.createdAt ? new Date(c.createdAt).toLocaleDateString("pt-BR") : "—"}</td>
          </tr>))}</tbody></table></div></>}
    </section></main></div>);
}
