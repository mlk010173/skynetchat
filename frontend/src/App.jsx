import { Suspense, lazy, useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import Home from "./pages/Home.jsx";
import ProtectedRoute from "./components/ProtectedRoute.jsx";
import { AuthProvider } from "./auth.jsx";
import PortaoManutencao from "./components/TelasManutencao.jsx";

// Fora da Home, cada página vira um chunk próprio: a abertura só baixa o chat.
// (HashRouter e os caminhos das rotas não mudam.)
// Os importadores têm nome para o MESMO import() servir ao lazy e ao
// prefetch ao apontar para o link (ver PrecarregarAoApontar): o navegador
// reaproveita o módulo já baixado e a navegação não espera a rede.
const importarLogin = () => import("./pages/Login.jsx");
const importarSignUp = () => import("./pages/SignUp.jsx");
const importarRecovery = () => import("./pages/Recovery.jsx");
const importarResetPassword = () => import("./pages/ResetPassword.jsx");
const importarDashboard = () => import("./pages/Dashboard.jsx");
const importarAccount = () => import("./pages/Account.jsx");
const importarSettings = () => import("./pages/Settings.jsx");
const importarTerms = () => import("./pages/Terms.jsx");
const importarIntegracoes = () => import("./pages/Integracoes.jsx");
const importarWidgets = () => import("./pages/Widgets.jsx");
const importarFerramentas = () => import("./pages/Ferramentas.jsx");
const importarPermissoes = () => import("./pages/Permissoes.jsx");
const importarCrm = () => import("./pages/Crm.jsx");
const importarSandbox = () => import("./pages/Sandbox.jsx");
const importarLembretes = () => import("./pages/Lembretes.jsx");
const importarDevtool = () => import("./pages/Devtool.jsx");
const importarArquivo = () => import("./pages/Arquivo.jsx");
const importarPrivacidade = () => import("./pages/Privacidade.jsx");
const importarSitePermissions = () => import("./pages/SitePermissions.jsx");
const importarComputador = () => import("./pages/Computador.jsx");
const importarAdmin = () => import("./pages/Admin.jsx");
const importarBannerCookies = () => import("./components/BannerCookies.jsx");

// Chunk 404 pós-deploy: a aba aberta com o index antigo pede um hash que
// já não existe no servidor. Recarregar uma vez busca o index novo (o hash
// da rota se preserva) em vez de cair no cartão de erro da Guarda. Sem
// gravar nada em storage (consentimento): o anti-loop é o tipo da
// navegação — se esta carga já veio de um reload, o erro sobe para a
// Guarda, que oferece o recarregar manual. Erro que não é de carga de
// chunk (bug de verdade no módulo) nunca recarrega: sobe direto.
const ERRO_DE_CHUNK = /dynamically imported module|module script failed|unable to preload css/i;
function lazyComRecuperacao(importar) {
  return lazy(() =>
    importar().catch((erro) => {
      const jaRecarregou =
        typeof performance !== "undefined" &&
        performance.getEntriesByType?.("navigation")?.[0]?.type === "reload";
      if (!jaRecarregou && ERRO_DE_CHUNK.test(String(erro?.message ?? erro)) && typeof window !== "undefined") {
        window.location.reload();
        // mantém o Suspense (sem flash de erro) enquanto a página recarrega
        return new Promise(() => {});
      }
      throw erro;
    }),
  );
}

const Login = lazyComRecuperacao(importarLogin);
const SignUp = lazyComRecuperacao(importarSignUp);
const Recovery = lazyComRecuperacao(importarRecovery);
const ResetPassword = lazyComRecuperacao(importarResetPassword);
const Dashboard = lazyComRecuperacao(importarDashboard);
const Account = lazyComRecuperacao(importarAccount);
const Settings = lazyComRecuperacao(importarSettings);
const Terms = lazyComRecuperacao(importarTerms);
const Integracoes = lazyComRecuperacao(importarIntegracoes);
const Widgets = lazyComRecuperacao(importarWidgets);
const Ferramentas = lazyComRecuperacao(importarFerramentas);
const Permissoes = lazyComRecuperacao(importarPermissoes);
const Crm = lazyComRecuperacao(importarCrm);
const Sandbox = lazyComRecuperacao(importarSandbox);
const Lembretes = lazyComRecuperacao(importarLembretes);
const Devtool = lazyComRecuperacao(importarDevtool);
const Arquivo = lazyComRecuperacao(importarArquivo);
const Privacidade = lazyComRecuperacao(importarPrivacidade);
const SitePermissions = lazyComRecuperacao(importarSitePermissions);
const Computador = lazyComRecuperacao(importarComputador);
const Admin = lazyComRecuperacao(importarAdmin);
// Banner/painel de consentimento em TODAS as rotas (nao so na Home):
// quem entra direto em /login ou /settings tambem decide antes de
// qualquer gravacao nao essencial.
const BannerCookies = lazyComRecuperacao(importarBannerCookies);

// Prefetch oportunista: apontar/focar/tocar num link interno começa a
// baixar o chunk daquela rota antes do clique (chunks de rota medem
// ~3–34KB no build atual), sem baixar nada de quem não demonstrou
// intenção — o lazy continua valendo para todo o resto. Respeita
// economia de dados e conexão 2g; cada rota prefetchada uma vez só.
const PREFETCH_POR_ROTA = {
  "/login": importarLogin, "/sign-up": importarSignUp, "/recovery": importarRecovery,
  "/reset-password": importarResetPassword, "/dashboard": importarDashboard,
  "/account": importarAccount, "/settings": importarSettings, "/terms": importarTerms,
  "/integracoes": importarIntegracoes, "/widgets": importarWidgets,
  "/ferramentas": importarFerramentas, "/permissoes": importarPermissoes,
  "/crm": importarCrm, "/codex": importarSandbox, "/lembretes": importarLembretes,
  "/devtool": importarDevtool, "/arquivo": importarArquivo,
  "/privacidade": importarPrivacidade, "/cookies": importarPrivacidade,
  "/site-permissions": importarSitePermissions, "/computador": importarComputador,
  "/inspecionar": importarComputador, "/admin": importarAdmin,
};
const jaPrecarregadas = new Set();
function precarregarRota(caminho) {
  const importar = PREFETCH_POR_ROTA[caminho];
  if (!importar || jaPrecarregadas.has(caminho)) return;
  const conexao = typeof navigator !== "undefined" ? navigator.connection : undefined;
  if (conexao?.saveData || /2g$/.test(conexao?.effectiveType ?? "")) return;
  jaPrecarregadas.add(caminho);
  // Falha de prefetch não quebra nada aqui; se o clique vier, o lazy
  // tenta e o lazyComRecuperacao trata o chunk quebrado.
  importar().catch(() => {});
}

function PrecarregarAoApontar() {
  useEffect(() => {
    const aoApontar = (evento) => {
      const link = evento.target?.closest?.('a[href^="#/"]');
      if (!link) return;
      precarregarRota(link.getAttribute("href").slice(1).split(/[?#]/)[0]);
    };
    document.addEventListener("pointerover", aoApontar, { passive: true });
    document.addEventListener("focusin", aoApontar);
    document.addEventListener("touchstart", aoApontar, { passive: true });
    return () => {
      document.removeEventListener("pointerover", aoApontar);
      document.removeEventListener("focusin", aoApontar);
      document.removeEventListener("touchstart", aoApontar);
    };
  }, []);
  return null;
}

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
      <PrecarregarAoApontar />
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
