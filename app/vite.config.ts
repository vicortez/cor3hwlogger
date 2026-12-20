import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cor3hwloggerBrowserDevBridge } from "./vite.dev-bridge";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), cor3hwloggerBrowserDevBridge()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
