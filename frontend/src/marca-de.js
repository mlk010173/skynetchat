// Qual marca combina com uma URL/texto: só os padrões, sem os paths SVG
// dos logos (marcas.jsx, ~50KB). Quem só decide o slug não baixa os logos;
// o componente Marca entra lazy quando um logo aparece na tela.

const DOMINIOS = [
  ["github", /(github\.com|github\.io|githubusercontent)/i],
  ["gitlab", /(gitlab\.com)/i],
  ["youtube", /(youtube\.com|youtu\.be|ytimg)/i],
  ["spotify", /(spotify\.com|scdn\.co)/i],
  ["soundcloud", /(soundcloud\.com|sndcdn\.com)/i],
  ["vimeo", /(vimeo\.com)/i],
  ["supabase", /(supabase\.co|supabase\.com)/i],
  ["vercel", /(vercel\.com|vercel\.app)/i],
  ["cloudflare", /(cloudflare\.com)/i],
  ["gmail", /(mail\.google\.com|gmail\.com)/i],
  ["whatsapp", /(whatsapp\.com|wa\.me)/i],
  ["telegram", /(telegram\.org|t\.me)/i],
  ["instagram", /(instagram\.com)/i],
  ["x", /(x\.com|twitter\.com)/i],
  ["linkedin", /(linkedin\.com)/i],
  ["npm", /(npmjs\.com|npmjs\.org|registry\.npmjs)/i],
  ["docker", /(docker\.com|docker\.io|hub\.docker\.com)/i],
  ["figma", /(figma\.com)/i],
  ["notion", /(notion\.so|notion\.site)/i],
  ["google", /(google\.com|googleapis\.com)/i],
  ["stripe", /(stripe\.com)/i],
  ["paypal", /(paypal\.com)/i],
  ["apple", /(apple\.com)/i],
  ["android", /(android\.com|play\.google\.com)/i],
  ["react", /(react\.dev|reactjs\.org)/i],
  ["nodedotjs", /(nodejs\.org)/i],
  ["python", /(python\.org|pypi\.org)/i],
  ["postgresql", /(postgresql\.org|postgres\.app)/i],
  ["typescript", /(typescriptlang\.org)/i],
  ["javascript", /(javascript\.com|developer\.mozilla\.org)/i],
  ["tailwindcss", /(tailwindcss\.com)/i],
  ["linux", /(linux\.org|kernel\.org|debian\.org|ubuntu\.com)/i],
  ["reddit", /(reddit\.com)/i],
  ["discord", /(discord\.com|discord\.gg)/i],
  ["slack", /(slack\.com)/i],
  ["trello", /(trello\.com)/i],
  ["openai", /(openai\.com|chatgpt\.com|chat\.openai\.com)/i],
  ["huggingface", /(huggingface\.co)/i],
  ["stackoverflow", /(stackoverflow\.com)/i],
  ["wikipedia", /(wikipedia\.org|wikipedia\.com)/i],
];

const PALAVRAS = [
  ["github", /\bgithub\b/i], ["gitlab", /\bgitlab\b/i], ["youtube", /\byoutube\b|youtu\.be/i],
  ["spotify", /\bspotify\b/i], ["soundcloud", /\bsoundcloud\b/i], ["vimeo", /\bvimeo\b/i],
  ["supabase", /\bsupabase\b/i], ["vercel", /\bvercel\b/i], ["npm", /\bnpm\b/i],
  ["docker", /\bdocker\b/i], ["figma", /\bfigma\b/i], ["notion", /\bnotion\b/i],
  ["openai", /\bopenai\b|chatgpt/i], ["huggingface", /hugging ?face/i],
  ["python", /\bpython\b|pypi/i], ["postgresql", /postgres/i], ["nodedotjs", /node\.?js/i],
  ["typescript", /typescript/i], ["javascript", /javascript/i], ["react", /\breact\b/i],
  ["tailwindcss", /tailwind/i], ["linux", /\blinux\b|debian|ubuntu/i], ["android", /\bandroid\b/i],
  ["apple", /\biphone\b|\bapple\b|ios\b/i], ["whatsapp", /whatsapp/i], ["telegram", /telegram/i],
  ["instagram", /instagram/i], ["linkedin", /linkedin/i], ["x", /\btwitter\b/i],
  ["gmail", /gmail|e-?mail/i], ["stackoverflow", /stack ?overflow/i], ["wikipedia", /wikipedia/i],
  ["cloudflare", /cloudflare/i], ["stripe", /stripe/i], ["paypal", /paypal/i], ["slack", /\bslack\b/i],
  ["discord", /discord/i], ["reddit", /reddit/i], ["trello", /trello/i], ["google", /google/i],
];

/** Descobre a marca a partir de uma URL ou de um texto. */
export function marcaDe(alvo = "") {
  const t = String(alvo || "").toLowerCase();
  if (!t) return "";
  for (const [slug, re] of DOMINIOS) if (re.test(t)) return slug;
  for (const [slug, re] of PALAVRAS) if (re.test(t)) return slug;
  return "";
}
