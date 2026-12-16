import type { BrowserWallet, UTxO } from "@meshsdk/core";

/**
 * LV-17: filter UTxOs that Lace/Eternl still report from cache after they were
 * spent on-chain. Building a transaction with a spent input causes
 * `BadInputsUTxO` and false collateral failures.
 */

export type LiveUtxoProvider = {
  fetchUTxOs(txHash: string, outputIndex?: number): Promise<UTxO[]>;
};

export type LiveUtxoOptions = {
  provider: LiveUtxoProvider;
  /** How long a transaction's outputs stay cached (default 10 s). */
  cacheTtlMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
};

export class LiveUtxoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveUtxoError";
  }
}

const MIN_PURE_ADA_COLLATERAL = 5_000_000n;

function outRefKey(utxo: UTxO): string {
  return `${utxo.input.txHash.toLowerCase()}#${utxo.input.outputIndex}`;
}

/** True when the UTxO holds only ADA and meets the 5 ADA collateral floor. */
export function isPureAdaCollateral(utxo: UTxO): boolean {
  if (utxo.output.amount.length !== 1) return false;
  const entry = utxo.output.amount[0];
  if (entry.unit !== "lovelace") return false;
  return BigInt(entry.quantity) >= MIN_PURE_ADA_COLLATERAL;
}

/**
 * Keep only UTxOs whose transaction outputs still exist on-chain.
 * Throws `LiveUtxoError` when the chain check itself fails, so callers never
 * build a transaction from unverified (possibly spent) UTxOs.
 */
export async function filterLiveUtxos(
  utxos: UTxO[],
  options: LiveUtxoOptions,
): Promise<UTxO[]> {
  if (utxos.length === 0) return [];
  const provider = options.provider;
  const ttl = options.cacheTtlMs ?? 10_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; outputs: UTxO[] }>();
  const inFlight = new Map<string, Promise<UTxO[]>>();

  async function fetchLiveOutputs(txHash: string): Promise<UTxO[]> {
    const key = txHash.toLowerCase();
    const cached = cache.get(key);
    if (cached && now() - cached.at < ttl) return cached.outputs;
    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      let outputs: UTxO[];
      try {
        outputs = await provider.fetchUTxOs(txHash);
      } catch (err) {
        throw new LiveUtxoError(
          `Could not verify live UTxOs for transaction ${txHash}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (!Array.isArray(outputs)) {
        throw new LiveUtxoError(
          `Chain provider returned an invalid UTxO response for transaction ${txHash}`,
        );
      }
      cache.set(key, { at: now(), outputs });
      return outputs;
    })();

    inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(key);
    }
  }

  const txHashes = [...new Set(utxos.map((u) => u.input.txHash))];
  const liveKeys = new Set<string>();
  const results = await Promise.all(
    txHashes.map(async (hash) => [hash, await fetchLiveOutputs(hash)] as const),
  );
  for (const [, outputs] of results) {
    for (const output of outputs) liveKeys.add(outRefKey(output));
  }
  return utxos.filter((u) => liveKeys.has(outRefKey(u)));
}

/**
 * Wrap a CIP-30 `BrowserWallet` so `getUtxos()` and `getCollateral()` only
 * return UTxOs that still exist on-chain. `getCollateral()` falls back to the
 * smallest live pure-ADA UTxO >= 5 ADA when the wallet returns none or stale
 * collateral. All other methods delegate to the original wallet.
 */
export function wrapWalletLiveUtxos(
  wallet: BrowserWallet,
  options: LiveUtxoOptions,
): BrowserWallet {
  const filter = (utxos: UTxO[]) => filterLiveUtxos(utxos, options);

  const getLiveUtxos = async (amount?: unknown): Promise<UTxO[]> => {
    const raw =
      amount === undefined
        ? await wallet.getUtxos()
        : await (
            wallet.getUtxos as unknown as (value: unknown) => Promise<UTxO[]>
          ).call(wallet, amount);
    return filter(raw);
  };

  const getLiveCollateral = async (): Promise<UTxO[]> => {
    const raw = await wallet.getCollateral();
    const live = await filter(raw);
    if (live.length > 0) return live;
    const liveUtxos = await getLiveUtxos();
    const candidates = liveUtxos
      .filter(isPureAdaCollateral)
      .sort((a, b) => {
        const qa = BigInt(a.output.amount[0].quantity);
        const qb = BigInt(b.output.amount[0].quantity);
        return qa < qb ? -1 : qa > qb ? 1 : 0;
      });
    return candidates.length > 0 ? [candidates[0]] : [];
  };

  return new Proxy(wallet, {
    get(target, prop) {
      if (prop === "getUtxos") return getLiveUtxos;
      if (prop === "getCollateral") return getLiveCollateral;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as BrowserWallet;
}
