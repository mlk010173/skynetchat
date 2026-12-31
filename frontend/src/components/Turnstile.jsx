import { useEffect, useRef } from "react";

/**
 * Turnstile (Cloudflare) — encanamento pronto, desligado por padrão.
 *
 * Sem VITE_TURNSTILE_SITE_KEY (estado atual): não renderiza nada, não
 * carrega script e não bloqueia nenhum fluxo. Com a sitekey pública no
 * build, carrega o script oficial e renderiza o widget; o token vai
 * para o backend no campo que cada função espera:
 *   - auth-code (signup por código): `turnstile_token`
 *   - auth (access-code):            `turnstileToken`
 *
 * ORDEM DE LIGAÇÃO: deployar o frontend COM a sitekey primeiro; só
 * depois ligar TURNSTILE_SECRET no backend. Ligar o secret antes
 * reprova todo cadastro (o backend passa a exigir token que o
 * frontend antigo não envia).
 *
 * CSP: o script e o iframe vêm de https://challenges.cloudflare.com —
 * a CSP de produção (vercel.json) precisa liberar esse domínio em
 * script-src e frame-src antes de a sitekey entrar no build.
 */
export const TURNSTILE_SITE_KEY = String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "").trim();
export const turnstileLigado = TURNSTILE_SITE_KEY.length > 0;

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise = null;

function carregarScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile indisponível")));
      script.onerror = () => { scriptPromise = null; reject(new Error("falha ao carregar o Turnstile")); };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

/** onToken(token|null): chamado ao validar, expirar ou falhar. */
export default function Turnstile({ onToken }) {
  const caixa = useRef(null);
  const callback = useRef(onToken);
  callback.current = onToken;

  useEffect(() => {
    if (!turnstileLigado || !caixa.current) return undefined;
    let vivo = true;
    let widgetId = null;
    carregarScript()
      .then((turnstile) => {
        if (!vivo || !caixa.current) return;
        widgetId = turnstile.render(caixa.current, {
          sitekey: TURNSTILE_SITE_KEY,
          theme: "auto",
          callback: (token) => callback.current?.(token),
          "expired-callback": () => callback.current?.(null),
          "error-callback": () => callback.current?.(null),
        });
      })
      .catch(() => { if (vivo) callback.current?.(null); });
    return () => {
      vivo = false;
      if (widgetId != null && window.turnstile) {
        try { window.turnstile.remove(widgetId); } catch { /* widget já removido */ }
      }
    };
  }, []);

  if (!turnstileLigado) return null;
  return <div ref={caixa} className="turnstile-box" aria-label="Verificação de segurança" />;
}
