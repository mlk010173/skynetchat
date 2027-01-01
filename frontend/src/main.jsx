import React from "react";
import ReactDOM from "react-dom/client";
import { HashRouter } from "react-router-dom";
import App from "./App.jsx";
import Guarda from "./components/Guarda.jsx";
import { instalarCapturaDeErros } from "./erros-locais.js";
import { iniciarSentry } from "./sentry.js";
import { aplicarEnforcement, aoMudarConsentimento } from "./consentimento.js";
import "./fonts.css";
import "./styles.css";
import "./design-ui.css";
import "./sistema.css";
import "./refino.css";
import "./layout.css";
import "./acessibilidade.css";
import "./movimento.css";
import "./mobile-limpo.css";
import "./app-nativo.css";

// Enforcement antes de tudo: apaga chaves de categorias nao liberadas
// (sem decisao/expirada/desligada). Sentry (analiticos) so inicia com
// aceite, agora ou quando o usuario aceitar no banner/painel.
aplicarEnforcement();
iniciarSentry();
aoMudarConsentimento(() => iniciarSentry());
// watchdog de boot (index.html): o bundle carregou e vai montar — desarma o
// timer para ele nunca trocar a tela depois; se o chunk falhar, ele dispara.
clearTimeout(window.__skynetBootWatchdog);
instalarCapturaDeErros();

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <HashRouter>
      <Guarda>
        <App />
      </Guarda>
    </HashRouter>
  </React.StrictMode>,
);
