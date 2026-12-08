import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  // `npm run dev:web` gives hot reload; API + WebSocket calls go to `wrangler dev`.
  server: { proxy: { "/api": { target: "http://localhost:8787", ws: true } } },
});
