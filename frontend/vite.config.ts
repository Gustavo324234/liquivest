import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  envPrefix: ["VITE_", "DEMETER_", "BLOCKFROST_", "KOIOS_", "CARDANO_"],
  envDir: "..",
  define: {
    global: "globalThis",
  },
  server: {
    proxy: {
      "/koios-preprod": {
        target: "https://preprod.koios.rest",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/koios-preprod/, ""),
      },
      "/koios-preview": {
        target: "https://preview.koios.rest",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/koios-preview/, ""),
      },
      "/koios-mainnet": {
        target: "https://api.koios.rest",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/koios-mainnet/, ""),
      },
    },
  },
  optimizeDeps: {
    exclude: ["liquivest-off-chain"],
  },
});
