/**
 * LV-14: `GET /api/streams/:network`
 *
 * Returns every unspent UTxO locked at the LiquiVest stream script. The chain
 * adapter tries the configured indexers in priority order. If any upstream
 * page fails, the route returns 502/503; it never returns a partial 200 list.
 */
import type { Context } from "hono";

import { ChainUnavailableError, type ChainAdapter } from "../chain.js";
import type { NetworkName, ServerConfig } from "../config.js";

export async function handleListStreams(
  c: Context,
  config: ServerConfig,
  chain: ChainAdapter,
): Promise<Response> {
  const network = c.req.param("network") as NetworkName;
  if (!config.networks[network]) {
    return c.json({ error: "Unknown network" }, 404);
  }
  try {
    const streams = await chain.fetchStreams(network);
    return c.json({ network, count: streams.length, streams });
  } catch (err) {
    if (err instanceof ChainUnavailableError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json(
      {
        error: err instanceof Error ? err.message : "Indexer request failed",
      },
      502,
    );
  }
}
