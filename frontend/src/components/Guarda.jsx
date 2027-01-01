import { Component } from "react";
import { capturarErro } from "../sentry.js";

/** Evita tela preta: se algo quebrar na renderização, mostra um cartão para recarregar. */
export default class Guarda extends Component {
  constructor(props) {
    super(props);
    this.state = { erro: null };
  }

  static getDerivedStateFromError(erro) {
    return { erro };
  }

  componentDidCatch(erro, info) {
    try {
      console.error("SKYNET falhou ao renderizar:", erro, info?.componentStack?.slice(0, 400));
    } catch {
      /* noop */
    }
    // Crash de render é a falha mais visível: reporta ao Sentry (só com
    // consentimento analíticos — capturarErro barra sem aceite; SDK nem
    // baixa). Sem isto o boundary escondia o erro do handler global
    // (auditoria 30, agente 28 P1). Rota vai sem query/fragmento de dados.
    try {
      const rota = (window.location.hash || "#/").split("?")[0].slice(0, 80);
      capturarErro(erro, { origem: "render", rota, acao: "guarda" });
    } catch { /* telemetria nunca quebra a tela de erro */ }
  }

  render() {
    if (!this.state.erro) return this.props.children;
    return (
      <div className="guarda-erro" role="alert">
        <h2>Algo quebrou nesta tela</h2>
        <p>{String(this.state.erro?.message ?? "erro inesperado").slice(0, 160)}</p>
        <div className="guarda-acoes">
          <button type="button" onClick={() => this.setState({ erro: null })}>Tentar de novo</button>
          <button type="button" className="secundario" onClick={() => window.location.reload()}>Recarregar</button>
          <a href="#/" onClick={() => this.setState({ erro: null })}>Voltar ao início</a>
        </div>
      </div>
    );
  }
}
