import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  type NativeScript,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  pubKeyAddress,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  type Credential,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import {
  findSettingsUtxo,
  type GiftCardProvider,
  SETTINGS_MIN_UTXO_LOVELACE,
  type SettingsRef,
} from "./contract.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * Minimum timelock delay (24 hours in ms) enforced for Mainnet Settings
 * deployments so users have a guaranteed window to react before parameter
 * changes take effect.
 */
export const MAINNET_MIN_APPLY_DELAY_MS = 86_400_000;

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
 * the governing credential (key or Native Script Multisig) allowed to propose
 * and apply changes, and the apply delay.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Governing credential (verification key or script/multisig). */
  authCredential?: Credential;
  /** Legacy payment key hash alias (supported for backward compatibility). */
  authKeyHash?: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** Resolve the governing Credential from a SettingsDeployment. */
export function resolveAuthCredential(deployment: SettingsDeployment): Credential {
  if (deployment.authCredential) {
    return deployment.authCredential;
  }
  if (deployment.authKeyHash) {
    return { kind: "key", hash: deployment.authKeyHash };
  }
  throw new Error("SettingsDeployment must specify authCredential or authKeyHash");
}

// STALE: old schema, replaced by deployments/preprod.json in LV-21.
// Kept only for backwards compatibility with the public Preprod deployment,
// which still uses the legacy settings datum and cannot be read by the new validator.
export const PREPROD_DEFAULT_DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "57696a2f66d86b9aff9398e929d91fbb1af0db417ad538c99ff8e28e94f4a992",
    outputIndex: 2,
  },
  authCredential: {
    kind: "key",
    hash: "3bf0f00f944a388c55f01e23dddc4ed68006a18b4fca4a92ff769ae6",
  },
  authKeyHash: "3bf0f00f944a388c55f01e23dddc4ed68006a18b4fca4a92ff769ae6",
  applyDelay: 0,
};

export const PREPROD_DEFAULT_TREASURY_STAKE_HASH =
  "6df2b843202392311ac4c61319ca3f31d7fd8cde4f25d52b209b2116";

export type LiquiVestParams = {
  paused: boolean;
  buyoutFeeBps: number;
  /** Full bech32 Cardano address (payment + optional inline stake credential). */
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
  const auth = resolveAuthCredential(deployment);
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

/** The settings NFT and address that `stream.spend` reads as a reference input. */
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
 * `Constr 0 [Constr 0 [Bool, Int, Address, Int]]`.
 *
 * `feeCollector` must be a valid bech32 Cardano address (no pointer stake).
 */
export function protocolSettingsData(params: LiquiVestParams): Data {
  if (!Number.isInteger(params.buyoutFeeBps) || params.buyoutFeeBps < 0 || params.buyoutFeeBps > 500) {
    throw new Error("buyoutFeeBps must be an integer between 0 and 500");
  }
  if (!Number.isInteger(params.maxValidityMs) || params.maxValidityMs < 60_000) {
    throw new Error("maxValidityMs must be an integer >= 60000");
  }
  const collectorData = addressToData(params.feeCollector);
  return mConStr0([
    mConStr0([
      params.paused ? mConStr1([]) : mConStr0([]),
      params.buyoutFeeBps,
      collectorData,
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

/**
 * Decode a Plutus `cardano/address.Address` JSON object back into a bech32
 * Cardano address. Rejects pointer stake credentials.
 */
export function decodePlutusAddress(
  value: PlutusJson | undefined,
  networkId: 0 | 1 = 0,
): string {
  if (constrIndex(value) !== 0 || (value?.fields?.length ?? 0) < 2) {
    throw new Error("Invalid Plutus Address in ProtocolSettings");
  }
  const [payJson, stakeOptJson] = value!.fields!;
  const payIdx = constrIndex(payJson);
  const payHash = payJson?.fields?.[0]?.bytes;
  if ((payIdx !== 0 && payIdx !== 1) || !payHash || payHash.length !== 56) {
    throw new Error("Invalid payment credential in Plutus Address");
  }

  const stakeOptIdx = constrIndex(stakeOptJson);
  let stakeHash: string | undefined;
  let isScriptStake = false;
  if (stakeOptIdx === 0) {
    const stakeWrap = stakeOptJson?.fields?.[0];
    if (constrIndex(stakeWrap) !== 0) {
      throw new Error("Pointer stake credentials are not supported in ProtocolSettings");
    }
    const stakeCred = stakeWrap?.fields?.[0];
    const stakeCredIdx = constrIndex(stakeCred);
    const hash = stakeCred?.fields?.[0]?.bytes;
    if ((stakeCredIdx !== 0 && stakeCredIdx !== 1) || !hash || hash.length !== 56) {
      throw new Error("Invalid inline stake credential in Plutus Address");
    }
    stakeHash = hash;
    isScriptStake = stakeCredIdx === 1;
  } else if (stakeOptIdx !== 1) {
    throw new Error("Invalid Option<StakeCredential> in Plutus Address");
  }

  const addrObj =
    payIdx === 0
      ? pubKeyAddress(payHash, stakeHash, isScriptStake)
      : scriptAddress(payHash, stakeHash, isScriptStake);
  return serializeAddressObj(addrObj, networkId);
}

function decodeParams(
  value: PlutusJson | undefined,
  networkId: 0 | 1,
): LiquiVestParams {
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
  if (feeField?.int === undefined || validityField?.int === undefined) {
    throw new Error("Invalid numeric fields in LiquiVestParams");
  }
  const feeCollector = decodePlutusAddress(collectorField, networkId);
  return {
    paused: flag === 1,
    buyoutFeeBps: Number(feeField.int),
    feeCollector,
    maxValidityMs: Number(validityField.int),
  };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(
  datumCbor: string,
  networkId: 0 | 1 = 0,
): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const currentParams = decodeParams(current, networkId);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const nextParams = nextValue ? decodeParams(nextValue, networkId) : null;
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

/**
 * Helper to build the native-script withdraw-0 part and manual authorizer option
 * when governing Settings via a Native Script Multisig (`kind: "script"`).
 */
function nativeAuthContext(
  auth: Credential,
  authNativeScript?: NativeScript | string,
): { authorizer?: { manual: true }; extraParts: PartEntry[] } {
  if (auth.kind === "key") {
    return { extraParts: [] };
  }
  if (!authNativeScript) {
    throw new Error(
      `Settings authCredential is a script (${auth.hash}); provide authNativeScript for withdraw-0 authorization`,
    );
  }
  return {
    authorizer: { manual: true },
    extraParts: [withdrawal.native({ script: authNativeScript, amount: 0n })],
  };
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
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`.
   */
  network: NetworkInput;
  /**
   * Native Script (object or CBOR hex) backing `authCredential` when it is a
   * `script` Multisig credential.
   */
  authNativeScript?: NativeScript | string;
};

/**
 * Build the transaction that launches a new Settings instance.
 * Enforces `applyDelay >= 86_400_000` (24h) on Mainnet.
 */
export async function launchSettings(
  input: SettingsInput & {
    applyDelay?: number;
    paused?: boolean;
    buyoutFeeBps?: number;
    /** Full bech32 address of the protocol fee collector. Defaults to payer changeAddress. */
    feeCollector?: string;
    maxValidityMs?: number;
    /** Optional explicit governing credential (defaults to payer's payment key). */
    authCredential?: Credential;
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const applyDelay = input.applyDelay ?? 0;
  const netId: 0 | 1 = networkConfig(input.network).networkId === 1 ? 1 : 0;
  const isMainnet = input.network === "mainnet" || netId === 1;
  if (
    isMainnet &&
    applyDelay < MAINNET_MIN_APPLY_DELAY_MS
  ) {
    throw new Error(
      `Mainnet Settings deployment requires applyDelay >= ${MAINNET_MIN_APPLY_DELAY_MS} ms (24 hours); got ${applyDelay}`,
    );
  }
  if (isMainnet && input.authCredential?.kind !== "script") {
    throw new Error(
      "Mainnet Settings deployment requires authCredential with kind 'script' (Native Script Multisig)",
    );
  }
  if (isMainnet && !input.feeCollector?.trim()) {
    throw new Error(
      "Mainnet Settings deployment requires an explicit feeCollector address",
    );
  }

  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authCredential: Credential =
    input.authCredential ?? { kind: "key", hash: paymentKeyHash(changeAddress) };

  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authCredential,
    ...(authCredential.kind === "key" ? { authKeyHash: authCredential.hash } : {}),
    applyDelay,
  };

  const initialParams: LiquiVestParams = {
    paused: input.paused ?? false,
    buyoutFeeBps: input.buyoutFeeBps ?? 30,
    feeCollector: input.feeCollector ?? changeAddress,
    maxValidityMs: input.maxValidityMs ?? 600_000,
  };

  const { authorizer, extraParts } = nativeAuthContext(
    authCredential,
    input.authNativeScript,
  );

  const parts: PartEntry[] = [
    ...launchParts({
      script: settingsScriptFor(deployment),
      seedUtxo: toMeshUtxo(seed),
      datum: {
        current: protocolSettingsData(initialParams),
        next: null,
        nextApply: null,
      },
      applyAuth: authCredential,
      authorizer,
      networkId: netId,
      minUtxoLovelace: SETTINGS_MIN_UTXO_LOVELACE,
    }),
    ...extraParts,
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  readonly networkId: 0 | 1;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.ref = settingsRefFor(input.deployment, this.networkId);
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
    return { utxo, ...decodeSettings(utxo.output.plutusData!, this.networkId) };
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
    authNativeScript?: NativeScript | string,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const auth = resolveAuthCredential(this.deployment);
    const { authorizer, extraParts } = nativeAuthContext(
      auth,
      authNativeScript ?? this.input.authNativeScript,
    );
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts: PartEntry[] = [
      ...proposeParts({
        ...timing,
        script: settingsScriptFor(this.deployment),
        settingsUtxo: utxo,
        datum,
        newValue: protocolSettingsData(nextParams),
        proposeAuth: auth,
        authorizer,
      }),
      ...extraParts,
    ];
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
    authNativeScript?: NativeScript | string,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { state } = await this.fetch();
    return this.proposeParams({ ...state.current, paused }, now, authNativeScript);
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(
    now?: number,
    authNativeScript?: NativeScript | string,
  ): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const auth = resolveAuthCredential(this.deployment);
    const { authorizer, extraParts } = nativeAuthContext(
      auth,
      authNativeScript ?? this.input.authNativeScript,
    );
    const parts: PartEntry[] = [
      ...applyParts({
        script: settingsScriptFor(this.deployment),
        settingsUtxo: utxo,
        datum,
        validFrom,
        applyAuth: auth,
        authorizer,
      }),
      ...extraParts,
    ];
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
