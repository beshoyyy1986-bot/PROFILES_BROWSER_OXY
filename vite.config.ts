import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// للتطوير المحلي: شغّل `npx wrangler dev` في تيرمينال، و`npm run dev` في تاني.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": "http://localhost:8787", "/mock": "http://localhost:8787" } },
});
