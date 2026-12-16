import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import path from "path";

function resolveNodePolyfillShims() {
  const shimsDir = path.resolve(
    __dirname,
    "node_modules/vite-plugin-node-polyfills/shims"
  );
  return {
    name: "resolve-node-polyfill-shims",
    resolveId(source: string) {
      if (source.startsWith("vite-plugin-node-polyfills/shims/")) {
        const shimName = source.replace("vite-plugin-node-polyfills/shims/", "");
        return path.resolve(shimsDir, shimName, "dist/index.js");
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [
    resolveNodePolyfillShims(),
    react(),
    nodePolyfills({
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  envPrefix: ["VITE_"],
  envDir: ".",
  define: {
    global: "globalThis",
  },
  server: {
    proxy: {
      // LV-17: the browser talks only to the LiquiVest backend proxy.
      // Start the server with `just build-server` / `just test-server` setup
      // (default LIQUIVEST_PORT=8787).
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
    },
  },
  optimizeDeps: {
    exclude: ["liquivest-off-chain"],
  },
  build: {
    commonjsOptions: {
      strictRequires: true,
      transformMixedEsModules: true,
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@cardano-sdk") || id.includes("@harmoniclabs")) return "cardano-vendor";
          if (id.includes("@meshsdk") || id.includes("@contracts-library")) return "mesh-vendor";
        },
      },
    },
  },
});
