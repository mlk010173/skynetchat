// Endereço de embed de mídia: função pura, separada do player para quem só
// precisa montar o link (rich.jsx) não baixar o MediaPlayer inteiro no
// chunk inicial. O player (media.jsx) importa e reexporta daqui.

export function provedorDaUrl(url) {
  const u = String(url || "");
  if (/open\.spotify\.com|spotify\.com/i.test(u)) return "spotify";
  if (/soundcloud\.com/i.test(u)) return "soundcloud";
  if (/vimeo\.com/i.test(u)) return "vimeo";
  if (/(youtube\.com|youtu\.be)/i.test(u)) return "youtube";
  if (/\.m3u8(\?|$)/i.test(u)) return "hls";
  if (/twitch\.tv\//i.test(u)) return "twitch";
  if (/\.(mp3|m4a|ogg|wav|opus)(\?|$)/i.test(u)) return "audio";
  if (/\.(mp4|webm)(\?|$)/i.test(u)) return "video";
  return "";
}

/** Monta o endereço de embed a partir de qualquer link de mídia. */
export function embedDeMidia(url) {
  const p = provedorDaUrl(url);
  if (p === "spotify") {
    const m = String(url).match(/open\.spotify\.com\/(track|album|playlist|episode|show|artist)\/(\w+)/);
    return m ? `https://open.spotify.com/embed/${m[1]}/${m[2]}?utm_source=generator&theme=0` : "";
  }
  if (p === "soundcloud") return `https://w.soundcloud.com/player/?url=${encodeURIComponent(url)}&color=%23ff4d4d&hide_related=true&show_comments=false`;
  if (p === "youtube") {
    const id = String(url).match(/(?:v=|youtu\.be\/|live\/|shorts\/|embed\/)([\w-]{11})/)?.[1];
    // autoplay: o clique em "enviar" conta como gesto do usuário e libera o som
    return id ? `https://www.youtube.com/embed/${id}?autoplay=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1` : "";
  }
  if (p === "twitch") {
    const canal = String(url).match(/twitch\.tv\/([\w]+)/i)?.[1];
    return canal ? `https://player.twitch.tv/?channel=${canal}&parent=${location.hostname}&autoplay=false` : "";
  }
  if (p === "vimeo") {
    const id = String(url).match(/vimeo\.com\/(?:video\/)?(\d+)/)?.[1];
    return id ? `https://player.vimeo.com/video/${id}` : "";
  }
  return "";
}
