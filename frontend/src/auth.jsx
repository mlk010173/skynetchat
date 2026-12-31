// Contexto de autenticação do SKYNETchat.
// Dois métodos convivem: e-mail+senha (Supabase Auth) e código secreto de 12 dígitos
// (edge function auth-code, que também devolve uma sessão Supabase real).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "./lib.js";
import { baseDoApp, forcaDaSenha, traduzirErro, urlSemSegredos } from "./auth-helpers.js";
import { definirDonoLocal } from "./dono-local.js";
import { limparMemoriaDoUsuario } from "./memoria.js";
import { limparArquivoDoUsuario } from "./historico.js";
import { limparPromptsDoUsuario } from "./prompts.js";

export { forcaDaSenha, traduzirErro };

const AuthCtx = createContext(null);

/** Apaga os dados locais do dono que saiu (memória, arquivo, prompts, artefatos). */
function limparDadosLocaisDoUsuario(dono) {
  if (!dono) return;
  limparMemoriaDoUsuario(dono);
  limparArquivoDoUsuario(dono);
  limparPromptsDoUsuario(dono);
  import("./artefato.jsx")
    .then((m) => m.limparArtefatosDoUsuario(dono))
    .catch(() => { /* modulo nao carregou: legado ja e apagado na leitura */ });
}

/** Junta query e fragmentos da URL (o roteador usa hash, e o Supabase devolve tokens no hash). */
function paramsDaUrl() {
  const out = new URLSearchParams(window.location.search);
  const pedacos = String(window.location.hash || "").split("#").filter(Boolean);
  for (const pedaco of pedacos) {
    const consulta = pedaco.includes("?") ? pedaco.slice(pedaco.indexOf("?") + 1) : pedaco;
    new URLSearchParams(consulta).forEach((valor, chave) => out.set(chave, valor));
  }
  return out;
}

export function AuthProvider({ children }) {
  const [sessao, setSessao] = useState(null);
  const [carregando, setCarregando] = useState(true);
  const [recuperacao, setRecuperacao] = useState(false);
  const capturouUrl = useRef(false);

  // Links de e-mail (confirmação e redefinição) chegam com tokens na URL.
  // Os segredos saem da barra IMEDIATAMENTE (antes de qualquer await):
  // se o setSession travar/falhar, nada fica em histórico/log/referrer.
  useEffect(() => {
    if (capturouUrl.current) return;
    capturouUrl.current = true;
    const p = paramsDaUrl();
    const acesso = p.get("access_token");
    const renovacao = p.get("refresh_token");
    const tokenHash = p.get("token_hash");
    const codigo = p.get("code");
    const tipo = p.get("type");
    const limpa = urlSemSegredos(window.location.href);
    if (limpa !== window.location.href) history.replaceState(null, "", limpa);
    if (!((acesso && renovacao) || tokenHash || codigo)) return;
    (async () => {
      try {
        if (acesso && renovacao) {
          await supabase.auth.setSession({ access_token: acesso, refresh_token: renovacao });
        } else if (tokenHash) {
          await supabase.auth.verifyOtp({ token_hash: tokenHash, type: tipo || "email" });
        } else if (codigo) {
          await supabase.auth.exchangeCodeForSession(codigo);
        }
        if (tipo === "recovery") setRecuperacao(true);
      } catch {
        /* link inválido/expirado: a tela de login explica; URL já está limpa */
      }
    })();
  }, []);

  const donoAnterior = useRef(undefined);
  useEffect(() => {
    let ativo = true;
    const aplicarSessao = (novaSessao) => {
      const novoDono = novaSessao?.user?.id ? String(novaSessao.user.id) : null;
      // Logout ou troca de conta: apaga os dados locais do dono anterior
      // (inclusive "anon") para a próxima conta não herdar nada.
      if (donoAnterior.current !== undefined && donoAnterior.current !== novoDono) {
        limparDadosLocaisDoUsuario(donoAnterior.current || "anon");
      } else if (donoAnterior.current === undefined && novoDono) {
        limparDadosLocaisDoUsuario("anon"); // resíduo de visitante anterior
      }
      donoAnterior.current = novoDono;
      definirDonoLocal(novoDono);
      setSessao(novaSessao ?? null);
      setCarregando(false);
    };
    supabase.auth.getSession()
      .then(({ data }) => { if (ativo) aplicarSessao(data.session ?? null); })
      .catch(() => { if (ativo) aplicarSessao(null); });
    const { data: assinatura } = supabase.auth.onAuthStateChange((evento, novaSessao) => {
      aplicarSessao(novaSessao ?? null);
      if (evento === "PASSWORD_RECOVERY") setRecuperacao(true);
      if (evento === "SIGNED_OUT") setRecuperacao(false);
    });
    return () => {
      ativo = false;
      assinatura?.subscription?.unsubscribe?.();
    };
  }, []);

  const entrar = useCallback(async (email, senha) => {
    let data, error;
    try {
      ({ data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password: senha }));
    } catch (e) { return { ok: false, erro: traduzirErro(e) }; }
    if (error) return { ok: false, erro: traduzirErro(error) };
    return { ok: true, sessao: data.session, precisaConfirmar: !data.user?.email_confirmed_at && !data.user?.confirmed_at };
  }, []);

  const cadastrar = useCallback(async (email, senha, nome) => {
    let data, error;
    try {
      ({ data, error } = await supabase.auth.signUp({
      email: email.trim(),
      password: senha,
      options: {
        data: { nome: nome?.trim() || null },
        emailRedirectTo: `${baseDoApp(window.location.origin, window.location.pathname)}#/login?confirmado=1`,
      },
      }));
    } catch (e) { return { ok: false, erro: traduzirErro(e) }; }
    if (error) return { ok: false, erro: traduzirErro(error) };
    return { ok: true, precisaConfirmar: !data.session, usuario: data.user };
  }, []);

  const sair = useCallback(async () => {
    const dono = donoAnterior.current;
    try { await supabase.auth.signOut(); } catch { /* sessão local encerra abaixo */ }
    limparDadosLocaisDoUsuario(dono || "anon");
    donoAnterior.current = null;
    definirDonoLocal(null);
    setSessao(null);
    return { ok: true };
  }, []);

  const recuperarSenha = useCallback(async (email) => {
    let error;
    try {
      ({ error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${baseDoApp(window.location.origin, window.location.pathname)}#/reset-password`,
      }));
    } catch (e) { return { ok: false, erro: traduzirErro(e) }; }
    if (error) return { ok: false, erro: traduzirErro(error) };
    return { ok: true };
  }, []);

  const definirNovaSenha = useCallback(async (senha) => {
    let error;
    try {
      ({ error } = await supabase.auth.updateUser({ password: senha }));
    } catch (e) { return { ok: false, erro: traduzirErro(e) }; }
    if (error) return { ok: false, erro: traduzirErro(error) };
    setRecuperacao(false);
    return { ok: true };
  }, []);

  const reenviarConfirmacao = useCallback(async (email) => {
    let error;
    try {
      ({ error } = await supabase.auth.resend({
        type: "signup",
        email: email.trim(),
        options: { emailRedirectTo: `${baseDoApp(window.location.origin, window.location.pathname)}#/login?confirmado=1` },
      }));
    } catch (e) { return { ok: false, erro: traduzirErro(e) }; }
    if (error) return { ok: false, erro: traduzirErro(error) };
    return { ok: true };
  }, []);

  const valor = useMemo(
    () => ({
      sessao,
      usuario: sessao?.user ?? null,
      email: sessao?.user?.email ?? null,
      nome: sessao?.user?.user_metadata?.nickname ?? sessao?.user?.user_metadata?.nome ?? null,
      papel: (() => {
        const bruto = String(
          sessao?.user?.app_metadata?.role ?? "",
        ).toLowerCase();
        return ["admin", "dev", "owner", "dono"].includes(bruto) ? "dev" : "user";
      })(),
      autenticado: Boolean(sessao),
      carregando,
      recuperacao,
      entrar,
      cadastrar,
      sair,
      recuperarSenha,
      definirNovaSenha,
      reenviarConfirmacao,
    }),
    [sessao, carregando, recuperacao, entrar, cadastrar, sair, recuperarSenha, definirNovaSenha, reenviarConfirmacao],
  );

  return <AuthCtx.Provider value={valor}>{children}</AuthCtx.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error("useAuth precisa estar dentro de <AuthProvider>");
  return ctx;
}
