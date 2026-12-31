// Só o que o app usa do SDK do Sentry. Este módulo é importado de forma
// dinâmica por sentry.js: o import nomeado aqui é o que permite ao Rollup
// descartar o resto do @sentry/react (o import dinâmico direto do pacote
// preservaria todas as exportações e o chunk passaria de 470KB).
export { captureException, init } from "@sentry/react";
