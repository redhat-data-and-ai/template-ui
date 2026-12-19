import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";

// https://vitejs.dev/config/
const proxyTarget = `http://127.0.0.1:${process.env.PORT || 8080}`;

// Branding URLs use /dist/frontend/*, where Fastify serves the production build.
// Vite serves public/ from the root, so map the prefix in dev only.
const serveDistAssetsInDev: Plugin = {
  name: "serve-dist-assets-in-dev",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      req.url = req.url?.replace(/^\/dist\/frontend\//, "/");
      next();
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), serveDistAssetsInDev],
  build: {
    lib: {
      entry: path.resolve(__dirname, "src/frontend/main.tsx"),
      name: "template-ui",
      fileName: (format) => `main.${format}.js`,
    },
    rollupOptions: {
      external: [],
      output: {
        globals: {},
        format: "umd",
        dir: path.resolve(__dirname, "dist/frontend"),
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src/frontend"),
    },
  },
  server: {
    proxy: {
      "/api": {
        target: proxyTarget,
        changeOrigin: true,
      },
      "/auth": {
        target: proxyTarget,
        changeOrigin: true,
      },
      "/login": {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
  define: {
    "process.env": {
      ENVIRONMENT: process.env.ENVIRONMENT,
    }, // Polyfill process.env with an empty object
  },
});
