import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { findSettingsUtxo, type GiftCardProvider, type SettingsRef } from "./contract.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds one value, `{ pause_protocol: Bool }`, that the gift card's
// `redeem` validator reads. Changing it takes two transactions: `propose` writes
// the new value as pending, and `apply` makes it current once `applyDelay` ms
// have passed since the proposal's validity window closed. The library gives
// each transaction as Mesh `TxBuilder` parts; this module builds them, the same
// way ./contract.ts builds the gift-card transactions.
//
// Like ./contract.ts, this module has no Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const f = fetcher as unknown as {
    fetchLatestBlock?: () => Promise<{ time?: number | string }>;
    get?: (url: string) => Promise<{ time?: number | string }>;
  };

  const block =
    typeof f.fetchLatestBlock === "function"
      ? await f.fetchLatestBlock()
      : await f.get!("blocks/latest");

  const time = Number(block?.time);
  if (!Number.isFinite(time)) {
    throw new Error("Provider did not return a latest block time");
  }
  // Koios/Blockfrost return unix seconds; normalize defensively.
  return time > 10_000_000_000 ? time : time * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); gift cards are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

export const PREPROD_DEFAULT_DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "57696a2f66d86b9aff9398e929d91fbb1af0db417ad538c99ff8e28e94f4a992",
    outputIndex: 2,
  },
  authKeyHash: "3bf0f00f944a388c55f01e23dddc4ed68006a18b4fca4a92ff769ae6",
  applyDelay: 0,
};

export const PREPROD_DEFAULT_TREASURY_STAKE_HASH =
  "6df2b843202392311ac4c61319ca3f31d7fd8cde4f25d52b209b2116";

export type LiquiVestParams = {
  paused: boolean;
  buyoutFeeBps: number;
  feeCollector: string;
  maxValidityMs: number;
};

/** The current value and any pending proposal. */
export type SettingsState = {
  current: LiquiVestParams;
  paused: boolean;
  pending: { params: LiquiVestParams; paused: boolean; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the gift card's `redeem` validator reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { params: LiquiVestParams }` as Plutus data:
 * `Constr 0 [Constr 0 [Bool, Int, ByteArray, Int]]`.
 */
export function protocolSettingsData(params: LiquiVestParams): Data {
  return mConStr0([
    mConStr0([
      params.paused ? mConStr1([]) : mConStr0([]),
      params.buyoutFeeBps,
      params.feeCollector,
      params.maxValidityMs,
    ]),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeParams(value: PlutusJson | undefined): LiquiVestParams {
  if (constrIndex(value) !== 0) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  const inner = value?.fields?.[0];
  if (constrIndex(inner) !== 0 || (inner?.fields?.length ?? 0) < 4) {
    throw new Error("Settings inner value is not a LiquiVestParams record");
  }
  const [pausedField, feeField, collectorField, validityField] = inner!.fields!;
  const flag = constrIndex(pausedField);
  if (flag !== 0 && flag !== 1) {
    throw new Error("Invalid pause_protocol Bool in LiquiVestParams");
  }
  if (
    feeField?.int === undefined ||
    collectorField?.bytes === undefined ||
    validityField?.int === undefined
  ) {
    throw new Error("Invalid fields in LiquiVestParams");
  }
  return {
    paused: flag === 1,
    buyoutFeeBps: Number(feeField.int),
    feeCollector: collectorField.bytes,
    maxValidityMs: Number(validityField.int),
  };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const currentParams = decodeParams(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const nextParams = nextValue ? decodeParams(nextValue) : null;
  const pending =
    nextParams && nextApplyValue?.int !== undefined
      ? {
          params: nextParams,
          paused: nextParams.paused,
          applyAfter: Number(nextApplyValue.int),
        }
      : null;
  return {
    state: { current: currentParams, paused: currentParams.paused, pending },
    datum: {
      current: protocolSettingsData(currentParams),
      next: pending ? protocolSettingsData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `GiftCardProvider`).
   */
  provider: GiftCardProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `{ pause_protocol: paused }`. Returns the built, UNSIGNED
 * transaction (`await built.sign()` then `await built.submit()`) and the
 * deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & {
    applyDelay?: number;
    paused?: boolean;
    buyoutFeeBps?: number;
    feeCollector?: string;
    maxValidityMs?: number;
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const initialParams: LiquiVestParams = {
    paused: input.paused ?? false,
    buyoutFeeBps: input.buyoutFeeBps ?? 30,
    feeCollector: input.feeCollector ?? authKeyHash,
    maxValidityMs: input.maxValidityMs ?? 600_000,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: protocolSettingsData(initialParams),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes updated `LiquiVestParams`, valid from
   * `now` (default: the chain's). Returns the built, UNSIGNED transaction and
   * the earliest time (POSIX ms) it can be applied.
   */
  async proposeParams(
    nextParams: LiquiVestParams,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(nextParams),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that proposes `{ pause_protocol: paused }` while
   * preserving all other current `LiquiVestParams`.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { state } = await this.fetch();
    return this.proposeParams({ ...state.current, paused }, now);
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
