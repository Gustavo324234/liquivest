import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Run integration test files sequentially so concurrent Yaci faucet top-ups
    // never collide on the same funding UTxO.
    fileParallelism: false,
  },
});
