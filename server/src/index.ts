/**
 * LiquiVest backend entry point.
 *
 * LV-13 provides the configuration, SQLite store and a minimal Hono app.
 * LV-14 and LV-15 add the provider proxy, indexer and settlement routes.
 *
 * Node >= 22.13 runs `node:sqlite` without flags. Node 24 prints an
 * ExperimentalWarning unless started with `--disable-warning=ExperimentalWarning`
 * (see the npm scripts and the Justfile).
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { createChainAdapter, type ChainAdapter } from "./chain.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { openDatabase, type LiquiVestDb } from "./db.js";
import { createDemoService, type DemoService } from "./demo.js";
import { registerDemoRoutes } from "./routes/demo.js";
import { handleProviderProxy } from "./routes/provider.js";
import {
  registerSettlementRoutes,
  type SettlementVerifier,
} from "./routes/settlements.js";
import { handleListStreams } from "./routes/streams.js";

export type AppDeps = {
  config: ServerConfig;
  db: LiquiVestDb;
  /** Injectable chain adapter for tests (default: real indexer fetch). */
  chain?: ChainAdapter;
  /** Injectable settlement verifier for tests (default: verifySettlementTx). */
  verifySettlement?: SettlementVerifier;
  /** Injectable demo sandbox service for tests (default: real SDK wallet). */
  demoService?: DemoService;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      networks: Object.keys(deps.config.networks),
    }),
  );

  // Touch the database so a broken store fails requests, not just startup.
  app.get("/api/config", (c) => {
    const networks: Record<string, { demoEnabled: boolean }> = {};
    for (const [name, network] of Object.entries(deps.config.networks)) {
      if (!network) continue;
      // Demo is never enabled on mainnet, even if a mnemonic was supplied.
      networks[name] = {
        demoEnabled: name === "preprod" && network.demo !== undefined,
      };
    }
    return c.json({ networks });
  });

  const chain = deps.chain ?? createChainAdapter(deps.config);
  app.all("/api/provider/:network/*", (c) => handleProviderProxy(c, deps.config));
  app.get("/api/streams/:network", (c) =>
    handleListStreams(c, deps.config, chain),
  );
  registerSettlementRoutes(app, {
    config: deps.config,
    db: deps.db,
    chain,
    verifySettlement: deps.verifySettlement,
  });
  registerDemoRoutes(app, {
    config: deps.config,
    db: deps.db,
    service: deps.demoService ?? createDemoService(deps.config),
  });

  return app;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

async function main(): Promise<void> {
  const envFile = resolve(process.cwd(), ".env");
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }

  const config = loadConfig(process.env);
  const db = openDatabase(config.databasePath);
  const app = createApp({ config, db });

  const server = serve(
    { fetch: app.fetch, port: config.port, hostname: config.host },
    (info) => {
      console.log(
        `LiquiVest server listening on http://${config.host}:${info.port} (networks: ${Object.keys(config.networks).join(", ")})`,
      );
    },
  );

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
