import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));

// The server mounts the build at /ui (staticRoute), so every asset URL is /ui/assets/...
export default defineConfig({
  root: here,
  base: "/ui/",
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL("../build/ui", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
  },
  server: {
    // `pnpm run dev:ui` against a server started with DASHBOARD_ENABLED on the default port.
    proxy: {
      "/api": "http://127.0.0.1:3001",
      "/agui": "http://127.0.0.1:3001",
    },
  },
});
