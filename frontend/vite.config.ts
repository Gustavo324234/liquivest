import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      globals: { Buffer: false, global: false, process: false },
    }),
  ],
  envPrefix: ["VITE_", "DEMETER_", "BLOCKFROST_", "KOIOS_", "CARDANO_"],
  envDir: "..",
  define: {
    global: "globalThis",
  },
  optimizeDeps: {
    exclude: ["liquivest-off-chain"],
  },
});
