import { Suspense, lazy, useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import Home from "./pages/Home.jsx";
import ProtectedRoute from "./components/ProtectedRoute.jsx";
import { AuthProvider } from "./auth.jsx";
import PortaoManutencao from "./components/TelasManutencao.jsx";

// Fora da Home, cada página vira um chunk próprio: a abertura só baixa o chat.
// (HashRouter e os caminhos das rotas não mudam.)
const Login = lazy(() => import("./pages/Login.jsx"));
const SignUp = lazy(() => import("./pages/SignUp.jsx"));
const Recovery = lazy(() => import("./pages/Recovery.jsx"));
const ResetPassword = lazy(() => import("./pages/ResetPassword.jsx"));
const Dashboard = lazy(() => import("./pages/Dashboard.jsx"));
const Account = lazy(() => import("./pages/Account.jsx"));
const Settings = lazy(() => import("./pages/Settings.jsx"));
const Terms = lazy(() => import("./pages/Terms.jsx"));
const Integracoes = lazy(() => import("./pages/Integracoes.jsx"));
const Widgets = lazy(() => import("./pages/Widgets.jsx"));
const Ferramentas = lazy(() => import("./pages/Ferramentas.jsx"));
const Permissoes = lazy(() => import("./pages/Permissoes.jsx"));
const Crm = lazy(() => import("./pages/Crm.jsx"));
const Sandbox = lazy(() => import("./pages/Sandbox.jsx"));
const Lembretes = lazy(() => import("./pages/Lembretes.jsx"));
const Devtool = lazy(() => import("./pages/Devtool.jsx"));
const Arquivo = lazy(() => import("./pages/Arquivo.jsx"));
const Privacidade = lazy(() => import("./pages/Privacidade.jsx"));
const SitePermissions = lazy(() => import("./pages/SitePermissions.jsx"));
const Computador = lazy(() => import("./pages/Computador.jsx"));
const Admin = lazy(() => import("./pages/Admin.jsx"));
// Banner/painel de consentimento em TODAS as rotas (nao so na Home):
// quem entra direto em /login ou /settings tambem decide antes de
// qualquer gravacao nao essencial.
const BannerCookies = lazy(() => import("./components/BannerCookies.jsx"));

function CarregandoPagina() {
  return (
    <div className="pagina-carregando" role="status" aria-live="polite">
      <span className="pagina-carregando-pulso" aria-hidden="true" />
      Carregando…
    </div>
  );
}

/** Banner discreto quando o aparelho fica sem internet; some ao reconectar. */
function BannerOffline() {
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const aoCair = () => setOffline(true);
    const aoVoltar = () => setOffline(false);
    window.addEventListener("offline", aoCair);
    window.addEventListener("online", aoVoltar);
    return () => {
      window.removeEventListener("offline", aoCair);
      window.removeEventListener("online", aoVoltar);
    };
  }, []);
  if (!offline) return null;
  return (
    <div className="banner-offline" role="alert">
      Sem conexão com a internet. O que já está na tela continua aqui; novas respostas voltam quando a conexão voltar.
    </div>
  );
}

const TITULOS = {
  "/": "SKYNETchat (ALPHA)", "/login": "Entrar · SKYNETchat", "/sign-up": "Criar conta · SKYNETchat",
  "/recovery": "Recuperar acesso · SKYNETchat", "/reset-password": "Nova senha · SKYNETchat",
  "/widgets": "Widgets · SKYNETchat", "/ferramentas": "Ferramentas · SKYNETchat",
  "/permissoes": "Permissões · SKYNETchat", "/crm": "CRM · SKYNETchat", "/codex": "Codex · SKYNETchat",
  "/lembretes": "Lembretes · SKYNETchat", "/devtool": "Devtool · SKYNETchat",
  "/arquivo": "Arquivo · SKYNETchat", "/computador": "Computador · SKYNETchat",
  "/inspecionar": "Inspecionar · SKYNETchat", "/terms": "Termos · SKYNETchat",
  "/privacidade": "Privacidade · SKYNETchat", "/site-permissions": "Permissões do site · SKYNETchat",
  "/integracoes": "Integrações · SKYNETchat", "/dashboard": "Painel · SKYNETchat",
  "/account": "Minha conta · SKYNETchat", "/admin": "ADM · SKYNETchat",
  "/settings": "Configurações · SKYNETchat",
};

function TituloDaRota() {
  const { pathname } = useLocation();
  useEffect(() => { document.title = TITULOS[pathname] ?? "SKYNETchat (ALPHA)"; }, [pathname]);
  return null;
}

export default function App() {
  return (
    <AuthProvider>
      <BannerOffline />
      <TituloDaRota />
      <Suspense fallback={null}><BannerCookies /></Suspense>
      <PortaoManutencao>
      <Suspense fallback={<CarregandoPagina />}>
        <Routes>
          {/* chat principal: aberto também no modo anônimo */}
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<Login />} />
          <Route path="/sign-up" element={<SignUp />} />
          <Route path="/recovery" element={<Recovery />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/widgets" element={<Widgets />} />
          <Route path="/ferramentas" element={<Ferramentas />} />
          <Route path="/permissoes" element={<Permissoes />} />
          <Route path="/crm" element={<Crm />} />
          <Route path="/codex" element={<Sandbox />} />
          <Route path="/lembretes" element={<Lembretes />} />
          <Route path="/devtool" element={<Devtool />} />
          <Route path="/arquivo" element={<Arquivo />} />
          <Route path="/computador" element={<Computador />} />
          <Route path="/inspecionar" element={<Computador />} />
          <Route path="/terms" element={<Terms />} />
          <Route path="/privacidade" element={<Privacidade />} />
          <Route path="/cookies" element={<Privacidade />} />
          <Route path="/site-permissions" element={<SitePermissions />} />
          <Route path="/integracoes" element={<Integracoes />} />
          {/* rotas que exigem conta */}
          <Route path="/dashboard" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
          <Route path="/account" element={<ProtectedRoute><Account /></ProtectedRoute>} />
          <Route path="/admin" element={<ProtectedRoute><Admin /></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute><Settings /></ProtectedRoute>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      </PortaoManutencao>
    </AuthProvider>
  );
}
