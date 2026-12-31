import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  base: process.env.VITE_BASE ?? "./",
  build: {
    // aviso só acima de 600KB: os chunks de rota/vendor ficam bem abaixo disso
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        // vendors estáveis em chunks próprios: cache longo no navegador e
        // download em paralelo, sem mudar rotas (HashRouter) nem contratos.
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (/[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler|@remix-run)[\\/]/.test(id)) return "vendor-react";
          if (id.includes("@supabase") || id.includes("iceberg-js") || /[\\/]node_modules[\\/]tslib[\\/]/.test(id)) return "vendor-supabase";
          if (id.includes("@sentry")) return "vendor-sentry";
          return "vendor";
        },
      },
    },
  },
});
