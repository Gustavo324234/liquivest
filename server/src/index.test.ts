import { describe, expect, it } from "vitest";

import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { createApp } from "./index.js";

const ADDRESS = `addr_test1${"q".repeat(50)}`;

function testConfig() {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: "a".repeat(56),
    PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
    PREPROD_SETTINGS_ADDRESS: ADDRESS,
  });
}

describe("createApp", () => {
  it("reports health and enabled networks", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config: testConfig(), db });
      const res = await app.request("/health");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, networks: ["preprod"] });
    } finally {
      db.close();
    }
  });

  it("reports demo enabled only when preprod has a demo mnemonic", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config: testConfig(), db });
      const res = await app.request("/api/config");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        networks: { preprod: { demoEnabled: false } },
      });
    } finally {
      db.close();
    }
  });
});
