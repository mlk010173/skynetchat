// Telas de estado do sistema: manutenção programada/em andamento,
// somente-leitura, degradado, offline/sem resposta e reconectando.
// Tudo vem de GET /manutencao (manutencao.js): polling com backoff,
// pausa com a aba oculta, eventos online/offline do navegador e botão
// "Verificar novamente" que faz fetch de verdade e mostra o ms medido.
// Sem payload de modo (backend ainda sem o contrato) = nenhuma tela.
// Integra o watchdog de boot sem duplicar: quem limpa o timer é o main.jsx
// ao montar; aqui só cuidamos do estado DEPOIS que o app carregou.
import { useCallback, useEffect, useRef, useState } from "react";
import { API, SUPA_ANON, getSession } from "../lib.js";
import { buscarStatus, esperaPoll, telaDoEstado } from "../manutencao.js";
import { TelaEstado } from "./TelaEstado.jsx";
import "./TelasManutencao.css";

export default function PortaoManutencao({ children }) {
  const [status, setStatus] = useState(null);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  const [verificando, setVerificando] = useState(false);
  const [ultimo, setUltimo] = useState(null);
  const [falhas, setFalhas] = useState(0);
  const [bypass, setBypass] = useState(false);
  const [proximaEm, setProximaEm] = useState(null);
  const [agora, setAgora] = useState(() => Date.now());
  const timerRef = useRef(null);
  const abortRef = useRef(null);
  const falhasRef = useRef(0);
  const statusRef = useRef(null);

  const verificar = useCallback(async () => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setVerificando(true);
    // Contrato único: /manutencao (não /status). Sessão vai junto p/
    // o SERVIDOR calcular bypass_permitido (só admin); sem sessão,
    // bypass=false. Cache no-store no buscarStatus.
    const sessao = await getSession().catch(() => null);
    const r = await buscarStatus({
      url: `${API}/manutencao`,
      headers: {
        ...(SUPA_ANON ? { apikey: SUPA_ANON } : {}),
        ...(sessao ? { Authorization: `Bearer ${sessao.access_token}` } : {}),
      },
      signal: ctl.signal,
    });
    if (ctl.signal.aborted) return r;
    setVerificando(false);
    setUltimo({ ...r, em: new Date() });
    if (r.ok) {
      falhasRef.current = 0;
      setFalhas(0);
      statusRef.current = r.status;
      setStatus(r.status);
      if (!r.status || r.status.modo === "normal" || !r.status.bypassPermitido) setBypass(false);
    } else {
      falhasRef.current += 1;
      setFalhas(falhasRef.current);
    }
    // agenda o próximo polling (pausado se a aba estiver oculta)
    clearTimeout(timerRef.current);
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      const espera = esperaPoll({ status: statusRef.current, falhasSeguidas: falhasRef.current });
      setProximaEm(Date.now() + espera);
      timerRef.current = setTimeout(() => { verificarRef.current?.(); }, espera);
    } else {
      setProximaEm(null);
    }
    return r;
  }, []);
  const verificarRef = useRef(verificar);
  verificarRef.current = verificar;

  useEffect(() => {
    verificarRef.current?.();
    const aoCair = () => { setOffline(true); clearTimeout(timerRef.current); setProximaEm(null); };
    const aoVoltar = () => { setOffline(false); verificarRef.current?.(); };
    const aoVisibilidade = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timerRef.current);
        setProximaEm(null);
      } else {
        verificarRef.current?.();
      }
    };
    window.addEventListener("offline", aoCair);
    window.addEventListener("online", aoVoltar);
    document.addEventListener("visibilitychange", aoVisibilidade);
    return () => {
      clearTimeout(timerRef.current);
      abortRef.current?.abort();
      window.removeEventListener("offline", aoCair);
      window.removeEventListener("online", aoVoltar);
      document.removeEventListener("visibilitychange", aoVisibilidade);
    };
  }, []);

  const tela = telaDoEstado({ status, offline, falhasSeguidas: falhas, bypassAtivo: bypass });

  // contagem real (próxima verificação, início programado, previsão),
  // só com tela de estado visível e aba em primeiro plano
  useEffect(() => {
    if (!tela) return undefined;
    const id = setInterval(() => {
      if (document.visibilityState !== "hidden") setAgora(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [tela]);

  // foco no título quando a tela bloqueante aparece (leitor de tela/teclado)
  const telaRef = useRef(null);
  useEffect(() => {
    if (tela === "manutencao" && telaRef.current !== "manutencao") {
      document.querySelector("[data-tm-foco]")?.focus?.();
    }
    telaRef.current = tela;
  }, [tela]);

  const segundosProxima = proximaEm ? Math.max(0, Math.ceil((proximaEm - agora) / 1000)) : null;
  const podeBypass = Boolean(status?.bypassPermitido); // decidido no servidor
  const telaEl = tela ? (
    <TelaEstado
      tela={tela}
      status={status}
      verificando={verificando}
      ultimo={ultimo}
      segundosProxima={segundosProxima}
      agoraMs={agora}
      podeBypass={podeBypass}
      onVerificar={() => verificarRef.current?.()}
      onBypass={() => setBypass(true)}
      onSairBypass={() => setBypass(false)}
    />
  ) : null;

  // Drenagem sem perder rascunho/stream: o app NUNCA desmonta. Na
  // manutenção bloqueante ele fica montado atrás da tela (oculto e
  // inerte p/ teclado/leitor), preservando composer, rascunho e a
  // resposta em andamento; ao voltar ao normal, reaparece intacto.
  const bloqueando = tela === "manutencao";
  return (
    <>
      {telaEl}
      <div
        hidden={bloqueando}
        aria-hidden={bloqueando || undefined}
        inert={bloqueando ? "" : undefined}
      >
        {children}
      </div>
    </>
  );
}
