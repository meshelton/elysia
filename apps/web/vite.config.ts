import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // In development the API runs separately; the browser talks to one origin.
    proxy: { "/api": process.env.API_URL ?? "http://localhost:3000" },
  },
});
