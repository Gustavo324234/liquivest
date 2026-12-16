/**
 * LV-14: `/api/provider/:network/*`
 *
 * Strict allow-list reverse proxy that hides infrastructure API keys. Only
 * exact method + path patterns are forwarded; any other path returns 404.
 * Bodies larger than 512 KB return 413. Upstream requests time out after 30 s.
 */
import type { Context } from "hono";

import {
  type IndexerConfig,
  type NetworkConfig,
  type NetworkName,
  type ServerConfig,
} from "../config.js";

export const MAX_PROXY_BODY_BYTES = 512 * 1024;
export const PROXY_TIMEOUT_MS = 30_000;

type RouteRule = { method: string; pattern: RegExp };

// LV-17: allow the extra routes used by Mesh's browser Blockfrost/Koios clients.
const BLOCKFROST_ROUTES: RouteRule[] = [
  { method: "GET", pattern: /^addresses\/[0-9a-z_]+\/utxos$/ },
  { method: "GET", pattern: /^addresses\/[0-9a-z_]+\/utxos\/[0-9a-f]+$/i },
  { method: "GET", pattern: /^addresses\/[0-9a-z_]+\/txs$/ },
  { method: "GET", pattern: /^addresses\/[0-9a-z_]+$/ },
  { method: "GET", pattern: /^accounts\/[0-9a-z_]+$/ },
  { method: "GET", pattern: /^txs\/[0-9a-f]{64}$/i },
  { method: "GET", pattern: /^txs\/[0-9a-f]{64}\/utxos$/i },
  { method: "GET", pattern: /^txs\/[0-9a-f]{64}\/metadata$/i },
  { method: "GET", pattern: /^blocks\/latest$/ },
  { method: "GET", pattern: /^blocks\/[0-9a-f]{64}$/i },
  { method: "GET", pattern: /^blocks\/[0-9]+$/ },
  { method: "GET", pattern: /^epochs\/latest\/parameters$/ },
  { method: "GET", pattern: /^assets\/[0-9a-f]+$/i },
  { method: "GET", pattern: /^assets\/[0-9a-f]+\/addresses$/i },
  { method: "GET", pattern: /^assets\/[0-9a-f]+\/txs$/i },
  { method: "GET", pattern: /^scripts\/[0-9a-f]{56}$/i },
  { method: "POST", pattern: /^tx\/submit$/ },
  { method: "POST", pattern: /^utils\/txs\/evaluate$/ },
  { method: "POST", pattern: /^utils\/txs\/evaluate\/utxos$/ },
];

const KOIOS_ROUTES: RouteRule[] = [
  { method: "GET", pattern: /^tip$/ },
  { method: "GET", pattern: /^epoch_params$/ },
  { method: "POST", pattern: /^address_utxos$/ },
  { method: "POST", pattern: /^address_info$/ },
  { method: "POST", pattern: /^tx_info$/ },
  { method: "POST", pattern: /^tx_utxos$/ },
  { method: "POST", pattern: /^tx_submit$/ },
  { method: "POST", pattern: /^submittx$/ },
  { method: "POST", pattern: /^ogmios$/ },
  { method: "POST", pattern: /^block_info$/ },
  { method: "POST", pattern: /^asset_addresses$/ },
  { method: "POST", pattern: /^asset_info$/ },
  { method: "POST", pattern: /^account_info$/ },
];

function proxyProvider(
  network: NetworkConfig,
): { kind: "blockfrost" | "koios"; indexer: IndexerConfig } | null {
  for (const indexer of network.indexers) {
    if (indexer.provider === "blockfrost" || indexer.provider === "koios") {
      return { kind: indexer.provider, indexer };
    }
  }
  return null;
}

function isAllowed(
  kind: "blockfrost" | "koios",
  method: string,
  path: string,
): boolean {
  const rules = kind === "blockfrost" ? BLOCKFROST_ROUTES : KOIOS_ROUTES;
  return rules.some((rule) => rule.method === method && rule.pattern.test(path));
}

function upstreamHeaders(
  kind: "blockfrost" | "koios",
  apiKey: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (kind === "blockfrost") {
    if (apiKey) {
      headers.project_id = apiKey;
      headers["dmtr-api-key"] = apiKey;
    }
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export async function handleProviderProxy(
  c: Context,
  config: ServerConfig,
): Promise<Response> {
  const url = new URL(c.req.url);
  const network = c.req.param("network") as NetworkName;
  const networkConfig = config.networks[network];
  if (!networkConfig) {
    return c.json({ error: "Unknown network" }, 404);
  }

  const prefix = `/api/provider/${network}/`;
  if (!url.pathname.startsWith(prefix)) {
    return c.json({ error: "Route not found" }, 404);
  }
  const path = url.pathname.slice(prefix.length);
  if (!path || path.includes("..") || path.includes("//")) {
    return c.json({ error: "Route not found" }, 404);
  }

  const provider = proxyProvider(networkConfig);
  if (!provider) {
    return c.json({ error: "No chain provider configured for this network" }, 503);
  }

  const method = c.req.method.toUpperCase();
  if (!isAllowed(provider.kind, method, path)) {
    return c.json({ error: "Route not allowed by the provider proxy" }, 404);
  }

  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_PROXY_BODY_BYTES) {
    return c.json({ error: "Payload too large" }, 413);
  }
  let body: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_PROXY_BODY_BYTES) {
      return c.json({ error: "Payload too large" }, 413);
    }
  }

  const headers = upstreamHeaders(provider.kind, provider.indexer.apiKey);
  const accept = c.req.header("accept");
  if (accept) headers.accept = accept;
  const contentType = c.req.header("content-type");
  if (contentType && body !== undefined) headers["content-type"] = contentType;

  const target = `${provider.indexer.url}/${path}${url.search}`;
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: body !== undefined && body.byteLength > 0 ? body : undefined,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const timeout = name === "TimeoutError" || name === "AbortError";
    return c.json(
      { error: timeout ? "Upstream request timed out" : "Upstream request failed" },
      timeout ? 503 : 502,
    );
  }

  if (upstream.status === 401 || upstream.status === 403 || upstream.status >= 500) {
    return c.json({ error: "Upstream provider error" }, 502);
  }

  const responseBody = await upstream.arrayBuffer();
  return new Response(responseBody, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
    },
  });
}
