import type { IFetcher } from "@meshsdk/core";

/** Default timeout (30 seconds) for chain provider HTTP requests. */
export const PROVIDER_TIMEOUT_MS = 30_000;

/**
 * Explicit error raised when a chain provider fails (HTTP 401/403/429/5xx,
 * network failure, or request timeout) instead of silently returning `[]`.
 */
export class ProviderError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(
    message: string,
    options?: { status?: number; code?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.status = options?.status;
    this.code = options?.code;
  }
}

type AxiosLikeError = {
  message?: string;
  code?: string;
  status?: number;
  response?: { status?: number; statusText?: string; data?: unknown };
};

type AxiosLikeInstance = {
  defaults?: { timeout?: number };
  interceptors?: {
    response?: {
      use: (
        onFulfilled: (res: unknown) => unknown,
        onRejected: (err: AxiosLikeError) => unknown,
      ) => number;
    };
  };
};

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as AxiosLikeError;
  if (typeof e.response?.status === "number") return e.response.status;
  if (typeof e.status === "number") return e.status;
  return undefined;
}

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const code = (err as AxiosLikeError).code;
  return typeof code === "string" ? code : undefined;
}

function toProviderError(method: string, err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const status = extractHttpStatus(err);
  const code = extractErrorCode(err);
  const detail =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err);
  const statusTag = status !== undefined ? ` (HTTP ${status})` : "";
  return new ProviderError(
    `Provider.${method} failed${statusTag}: ${detail}`,
    { status, code, cause: err },
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  method: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new ProviderError(
          `Provider.${method} timed out after ${timeoutMs}ms`,
          { code: "ETIMEDOUT" },
        ),
      );
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const GUARDED_METHODS = new Set([
  "fetchAddressUTxOs",
  "fetchUTxOs",
  "fetchLatestBlock",
  "fetchProtocolParameters",
  "fetchAccountInfo",
  "fetchAssetAddresses",
  "fetchAssetMetadata",
  "fetchBlockInfo",
  "fetchCollectionAssets",
  "fetchTxInfo",
  "get",
  "submitTx",
  "evaluateTx",
]);

/**
 * Wraps a Mesh chain provider (`BlockfrostProvider`, `YaciProvider`,
 * `KoiosProvider`, or any `IFetcher`) so that:
 *
 * 1. Every request enforces `timeoutMs` (default `PROVIDER_TIMEOUT_MS = 30_000`).
 * 2. Non-404 HTTP errors (401, 403, 429, 5xx) and network failures ALWAYS throw
 *    `ProviderError` ? never silently collapsing `fetchAddressUTxOs` into `[]`.
 * 3. Legitimate HTTP 404 responses on empty addresses still return `[]`.
 * 4. Prototype identity (`instanceof YaciProvider`, etc.) is preserved via `Proxy`.
 *
 * Guarded reads on the same provider instance run serially so the internal
 * axios error capture cannot leak between concurrent calls. For parallelism,
 * create separate provider instances.
 */
export function strictUtxoReads<T extends IFetcher>(
  provider: T,
  options?: { timeoutMs?: number },
): T {
  const timeoutMs = options?.timeoutMs ?? PROVIDER_TIMEOUT_MS;

  // Track non-404 axios errors that Mesh's internal `catch` blocks might swallow.
  // Safe because guarded calls are serialized by `queue` below.
  let lastFatalAxiosError: ProviderError | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const takeFatal = (): ProviderError | null => {
    const err = lastFatalAxiosError;
    lastFatalAxiosError = null;
    return err;
  };
  const axiosInst = (provider as unknown as { _axiosInstance?: AxiosLikeInstance })
    ._axiosInstance;

  if (axiosInst) {
    if (axiosInst.defaults) {
      axiosInst.defaults.timeout = timeoutMs;
    }
    axiosInst.interceptors?.response?.use(
      (res) => res,
      (err) => {
        const status = extractHttpStatus(err);
        // 404 is a valid "address has no UTxOs" response in Blockfrost/Yaci.
        if (status !== 404) {
          lastFatalAxiosError = toProviderError("http", err);
        }
        return Promise.reject(err);
      },
    );
  }

  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || typeof value !== "function") {
        return value;
      }
      if (!GUARDED_METHODS.has(prop)) {
        return value.bind(target);
      }

      return (...args: unknown[]) => {
        const run = async () => {
          takeFatal();
          try {
            const result = await withTimeout(
              Promise.resolve(value.apply(target, args)),
              timeoutMs,
              prop,
            );
            const fatal = takeFatal();
            if (fatal) {
              throw new ProviderError(
                `Provider.${prop} failed${fatal.status ? ` (HTTP ${fatal.status})` : ""}: ${fatal.message}`,
                { status: fatal.status, code: fatal.code, cause: fatal.cause ?? fatal },
              );
            }
            return result;
          } catch (err) {
            const captured = takeFatal();
            if (err instanceof ProviderError) throw err;
            if (captured) {
              throw new ProviderError(
                `Provider.${prop} failed${captured.status ? ` (HTTP ${captured.status})` : ""}: ${captured.message}`,
                {
                  status: captured.status,
                  code: captured.code,
                  cause: captured.cause ?? err,
                },
              );
            }
            throw toProviderError(prop, err);
          }
        };

        const p = queue.then(run, run);
        queue = p.catch(() => undefined);
        return p;
      };
    },
  });
}
