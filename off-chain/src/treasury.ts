import {
  type Asset,
  type BuiltTx,
  collateral,
  deserializeAddress,
  mConStr0,
  mConStr1,
  type NativeScript,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  TxBuildError,
  TxBuilder,
  type TxWallet,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  type DataCheck,
  feeCapScript,
  fullRecipientAllowListScript,
  launchParts,
  recipientDatumCheckScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  type WalletDatum,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
} from "@contracts-library/meshjs";

import { MAINNET_MIN_APPLY_DELAY_MS } from "./settings.js";
import {
  DEFAULT_TOKEN_COMPANION_LOVELACE,
  extractAddressCredentials,
  type GiftCardProvider,
  isAdaAsset,
  SETTINGS_MIN_UTXO_LOVELACE,
  type StreamDatum,
  streamDatumToData,
  unitOf,
  type VestedAssetInput,
} from "./contract.js";

/**
 * Lovelace on the smart-wallet continuation output. The contracts-library funds
 * it with 1.5 ADA, but a WalletDatum that lists three spender scripts needs
 * about 1.54 ADA, so the tx builder rejects the mint on a devnet.
 */
const SMART_WALLET_MIN_LOVELACE = 3_000_000n;

/** Raise the lovelace of the labeled `wallet` output above the ledger min-UTxO. */
function raiseWalletOutput(parts: PartEntry[], lovelace: bigint): PartEntry[] {
  return parts.map((part) => {
    if (typeof part !== "object" || part === null || !("kind" in part)) {
      return part;
    }
    if (part.kind !== "output" || part.label !== "wallet") return part;
    return {
      ...part,
      output: {
        ...part.output,
        amount: { ...part.output.amount, coin: lovelace.toString() },
      },
    };
  });
}

function stringToHex(value: string): string {
  return Buffer.from(value, "utf8").toString("hex");
}

const hashOf = (s: PlutusScript) => resolveScriptHash(s.code, s.version);

/** Default cap on the network fee of a treasury spend (`fee_cap`), in lovelace. */
export const DEFAULT_TREASURY_MAX_FEE = 3_000_000;

/** Minimum lovelace retained in the treasury continuation UTxO. */
export const TREASURY_MIN_LOVELACE = 2_000_000n;

/** Minimum lovelace of an operator UTxO used as collateral. */
export const COLLATERAL_MIN_LOVELACE = 5_000_000n;

/**
 * Recursive `DataCheck` for `recipient_datum_check` on `LiquiVest` outputs:
 * - Outer `StreamDatum` = `Constr 0 [schedule, beneficiary_stake, revocable, buyout]`
 * - `schedule` = `Constr 0 [beneficiary, locker, vesting, start_time, end_time, recovery_time]`
 * - Cryptographically pins `schedule.locker == admin` (NEVER `walletScriptHash`).
 * - Pins `buyout == None` (`Constr 1 []`).
 * - Optionally pins `revocable == True` (`Constr 1 []`) if `requireRevocable` is set.
 */
export function streamDatumAdminLockerCheck(
  admin: Credential,
  requireRevocable = false,
): DataCheck {
  return {
    kind: "constr",
    index: 0,
    fields: [
      {
        kind: "constr",
        index: 0,
        fields: [
          { kind: "anything" }, // beneficiary
          { kind: "equals", value: credentialToData(admin) }, // locker == admin
          { kind: "anything" }, // vesting
          { kind: "anything" }, // start_time
          { kind: "anything" }, // end_time
          { kind: "anything" }, // recovery_time
        ],
      },
      { kind: "anything" }, // beneficiary_stake
      requireRevocable
        ? { kind: "equals", value: mConStr1([]) }
        : { kind: "oneOf", values: [mConStr0([]), mConStr1([])] }, // revocable
      { kind: "equals", value: mConStr1([]) }, // buyout == None
    ],
  };
}

type Part = Exclude<PartEntry, false | null | undefined | readonly PartEntry[]>;

function flattenParts(entries: PartEntry): Part[] {
  if (entries === false || entries === null || entries === undefined) return [];
  if (Array.isArray(entries)) return (entries as PartEntry[]).flatMap(flattenParts);
  return [entries as Part];
}

/**
 * Compute the treasury continuation value after subtracting `outflow` and `fee`.
 * Throws if the treasury lacks sufficient assets or falls below `TREASURY_MIN_LOVELACE`.
 */
export function treasuryContinuation(
  walletUtxo: UTxO,
  outflow: Record<string, bigint>,
  fee: bigint,
): Asset[] {
  const left: Record<string, bigint> = {};
  for (const a of walletUtxo.output.amount) {
    left[a.unit] = (left[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  const out = { ...outflow, lovelace: (outflow.lovelace ?? 0n) + fee };
  for (const [unit, q] of Object.entries(out)) {
    const have = left[unit] ?? 0n;
    if (q > have) {
      throw new Error(`Treasury holds ${have} of ${unit}, but ${q} is needed`);
    }
    left[unit] = have - q;
  }
  if ((left.lovelace ?? 0n) < TREASURY_MIN_LOVELACE) {
    throw new Error(
      `Treasury would keep ${left.lovelace ?? 0n} lovelace, below its floor of ${TREASURY_MIN_LOVELACE}: deposit more ADA`,
    );
  }
  return Object.entries(left)
    .filter(([unit, q]) => q > 0n || unit === "lovelace")
    .map(([unit, q]) => ({ unit, quantity: q.toString() }));
}

/**
 * Two-pass exact-fee solver: starts at `fee = 0n` and updates to `err.details.minFee`
 * when Mesh throws `FEE_TOO_LOW`, ensuring zero external change output.
 */
export async function fundingFee(
  build: (fee: bigint) => Promise<BuiltTx>,
  maxFee: bigint,
): Promise<BuiltTx> {
  let fee = 0n;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await build(fee);
    } catch (err) {
      if (!TxBuildError.is(err, "FEE_TOO_LOW")) throw err;
      fee = err.details.minFee;
      if (fee > maxFee) {
        throw new Error(
          `Treasury spend requires a fee of ${fee} lovelace, exceeding fee_cap of ${maxFee}`,
        );
      }
    }
  }
  throw new Error("Treasury spend fee did not settle");
}

export type SmartWalletTreasuryConfig = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** Seed UTxO for the one-shot Smart Wallet NFT. */
  seedUtxo: { txHash: string; outputIndex: number };
  /** WalletConfig Settings policy & token name. */
  settingsPolicy: string;
  settingsTokenName: string;
  /** Sovereign DAO Admin credential (key or Native Script Multisig) — also used as stream locker. */
  admin: Credential;
  /** Native Script backing `admin` when `admin.kind === "script"`. */
  adminNativeScript?: NativeScript | string;
  /** Script hash of the LiquiVest `stream.spend` validator. */
  liquivestScriptHash: string;
  /**
   * Exact full bech32 address of LiquiVest (including the DAO's StakeCredential)
   * pinned in `full_recipient_allow_list`.
   */
  liquivestStreamAddress: string;
  /** Maximum network fee in lovelace enforced by `fee_cap` (default 3_000_000). */
  maxFeeLovelace?: number;
  /** If true, `recipient_datum_check` requires every funded stream to start `revocable = true`. */
  requireRevocable?: boolean;
  walletTokenName?: string;
};

export class SmartWalletTreasury {
  readonly provider: GiftCardProvider;
  readonly network: NetworkInput;
  readonly networkId: 0 | 1;
  readonly wallet: TxWallet;
  readonly builder: TxBuilder;
  readonly admin: Credential;
  readonly adminNativeScript?: NativeScript | string;
  readonly liquivestScriptHash: string;
  readonly liquivestStreamAddress: string;
  readonly maxFeeLovelace: number;
  readonly walletTokenName: string;
  readonly walletScript: PlutusScript;
  readonly walletScriptHash: string;
  readonly walletAddress: string;
  readonly allowListScript: PlutusScript;
  readonly datumCheckScript: PlutusScript;
  readonly feeCapScriptInstance: PlutusScript;
  readonly spenderScripts: PlutusScript[];
  readonly walletDatum: WalletDatum;

  constructor(config: SmartWalletTreasuryConfig) {
    this.provider = config.provider;
    this.network = config.network;
    this.networkId = networkConfig(config.network).networkId === 1 ? 1 : 0;
    this.wallet = config.wallet;
    this.admin = config.admin;
    this.adminNativeScript = config.adminNativeScript;
    this.liquivestScriptHash = config.liquivestScriptHash;
    this.liquivestStreamAddress = config.liquivestStreamAddress;
    this.maxFeeLovelace = config.maxFeeLovelace ?? DEFAULT_TREASURY_MAX_FEE;
    this.walletTokenName = config.walletTokenName ?? stringToHex("liquivest-treasury");
    this.builder = new TxBuilder({
      network: config.network,
      provider: config.provider,
    });

    this.walletScript = smartWalletScript({
      seedUtxo: config.seedUtxo,
      settingsPolicy: config.settingsPolicy,
      settingsTokenName: config.settingsTokenName,
      walletTokenName: this.walletTokenName,
      admin: config.admin,
    });
    this.walletScriptHash = hashOf(this.walletScript);
    this.walletAddress = smartWalletScriptAddress(this.walletScript, this.networkId);

    const pinned = {
      wallet: { kind: "script", hash: this.walletScriptHash } as const,
      walletTokenName: this.walletTokenName,
    };

    // 1. full_recipient_allow_list: only the exact LiquiVest address with DAO StakeCredential
    this.allowListScript = fullRecipientAllowListScript({
      ...pinned,
      allowed: [this.liquivestStreamAddress],
    });

    // 2. recipient_datum_check: enforces inline StreamDatum with locker == admin & buyout == None
    this.datumCheckScript = recipientDatumCheckScript({
      ...pinned,
      rules: [
        {
          credential: { kind: "script", hash: this.liquivestScriptHash },
          check: streamDatumAdminLockerCheck(this.admin, config.requireRevocable ?? false),
        },
      ],
    });

    // 3. fee_cap: bounds network fee burned by operational signers
    this.feeCapScriptInstance = feeCapScript({
      ...pinned,
      maxFee: this.maxFeeLovelace,
    });

    this.spenderScripts = [
      this.allowListScript,
      this.datumCheckScript,
      this.feeCapScriptInstance,
    ];
    this.walletDatum = {
      spenders: this.spenderScripts.map((s) => ({ scriptHash: hashOf(s), data: 0 })),
      depositors: [],
    };
  }

  async mintWalletToken(
    seedUtxo: UTxO,
    adminNativeScript?: NativeScript | string,
  ): Promise<BuiltTx> {
    const script = adminNativeScript ?? this.adminNativeScript;
    const isScriptAdmin = this.admin.kind === "script";
    if (isScriptAdmin && !script) {
      throw new Error(
        `Treasury admin is a script (${this.admin.hash}); provide adminNativeScript for withdraw-0 authorization`,
      );
    }
    const parts: PartEntry[] = [
      ...walletMintParts({
        script: this.walletScript,
        seedUtxo,
        walletTokenName: this.walletTokenName,
        datum: this.walletDatum,
        admin: this.admin,
        authorizer: isScriptAdmin ? { manual: true } : undefined,
        networkId: this.networkId,
        registerScripts: this.spenderScripts,
      }),
      ...(isScriptAdmin && script
        ? [withdrawal.native({ script, amount: 0n })]
        : []),
    ];
    return this.builder.build(raiseWalletOutput(parts, SMART_WALLET_MIN_LOVELACE), {
      payer: this.wallet,
    });
  }

  async deposit(walletUtxo: UTxO, depositAssets: Asset[] | bigint): Promise<BuiltTx> {
    const deposit: Asset[] =
      typeof depositAssets === "bigint"
        ? [{ unit: "lovelace", quantity: depositAssets.toString() }]
        : depositAssets;
    if (deposit.length === 0 || deposit.some((a) => BigInt(a.quantity) <= 0n)) {
      throw new Error("Deposit must contain positive asset quantities");
    }
    const parts = walletDepositParts({
      script: this.walletScript,
      walletUtxo,
      datum: this.walletDatum,
      deposit,
      depositorScripts: [],
    });
    return this.builder.build(parts, { payer: this.wallet });
  }

  async fetchTreasuryUtxos(): Promise<UTxO[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.walletAddress);
    // Yaci DevKit returns a dataHash next to the inline datum that does not
    // match the hash Mesh computes from it, and Mesh refuses such a UTxO. Keep
    // the datum and drop the hash so a later spend can resolve it.
    return utxos.map((utxo) => {
      if (utxo.output.plutusData === undefined) return utxo;
      const { dataHash: _dataHash, ...output } = utxo.output;
      return { ...utxo, output };
    });
  }

  private async pickCollateral(): Promise<UTxO> {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const pure = (u: (typeof utxos)[number]) =>
      Object.keys(u.value).every((unit) => unit === "lovelace");
    const [best] = utxos
      .filter((u) => u.value.lovelace >= COLLATERAL_MIN_LOVELACE)
      .sort((a, b) =>
        pure(a) !== pure(b)
          ? pure(a)
            ? -1
            : 1
          : a.value.lovelace < b.value.lovelace
            ? -1
            : a.value.lovelace > b.value.lovelace
              ? 1
              : 0,
      );
    if (!best) {
      throw new Error(
        "Operator wallet needs a UTxO of at least 5 ADA for Plutus collateral",
      );
    }
    return toMeshUtxo(best);
  }

  /**
   * Atomically spends from the Smart Wallet (invoking all 3 delegated withdraw-0
   * scripts: `full_recipient_allow_list`, `recipient_datum_check`, `fee_cap`)
   * and funds a single-asset ADA or native-token LiquiVest stream with
   * `schedule.locker == this.admin` and zero external change output.
   */
  async createStreamFromSmartWallet(params: {
    treasuryUtxo: UTxO;
    /** Smart Wallet config settings reference (WalletConfig). */
    walletSettingsUtxo: UTxO;
    beneficiaryAddress: string;
    /** Pure ADA stream amount (ignored if `asset` is provided). */
    amountLovelace?: bigint;
    /** Single vesting asset (ADA or native token such as USDM). */
    asset?: VestedAssetInput;
    /** Companion min-ADA for native-token streams (default 2_000_000n). */
    companionLovelace?: bigint;
    startTimeMs: number;
    endTimeMs: number;
    recoveryTimeMs?: number;
    revocable: boolean;
    signerKeyHashes: string[];
    /** Optional explicit collateral UTxO from the operator wallet. */
    collateralUtxo?: UTxO;
  }): Promise<BuiltTx> {
    const { payment: beneficiary, stake: beneficiaryStake } =
      extractAddressCredentials(params.beneficiaryAddress);

    const rawAsset: VestedAssetInput = params.asset
      ? {
          policyId: params.asset.policyId === "lovelace" ? "" : params.asset.policyId,
          assetName: params.asset.assetName === "lovelace" ? "" : params.asset.assetName,
          quantity: params.asset.quantity,
        }
      : { policyId: "", assetName: "", quantity: params.amountLovelace ?? 0n };

    if (rawAsset.quantity <= 0n) {
      throw new Error("Stream vesting asset quantity must be > 0");
    }

    const isAda = isAdaAsset(rawAsset.policyId, rawAsset.assetName);
    const companionLovelace =
      params.companionLovelace ?? DEFAULT_TOKEN_COMPANION_LOVELACE;

    const streamValue: Asset[] = isAda
      ? [{ unit: "lovelace", quantity: rawAsset.quantity.toString() }]
      : [
          { unit: "lovelace", quantity: companionLovelace.toString() },
          {
            unit: unitOf(rawAsset.policyId, rawAsset.assetName),
            quantity: rawAsset.quantity.toString(),
          },
        ];

    const outflow: Record<string, bigint> = {};
    for (const a of streamValue) {
      outflow[a.unit] = (outflow[a.unit] ?? 0n) + BigInt(a.quantity);
    }

    // Critical fix (LV-09): locker MUST be `this.admin` (NEVER `walletScriptHash`).
    const streamDatum: StreamDatum = {
      schedule: {
        beneficiary,
        locker: this.admin,
        vesting: [
          {
            policyId: rawAsset.policyId,
            assetName: rawAsset.assetName,
            total: rawAsset.quantity,
          },
        ],
        startTime: params.startTimeMs,
        endTime: params.endTimeMs,
        recoveryTime:
          params.recoveryTimeMs ?? params.endTimeMs + 365 * 24 * 60 * 60 * 1000,
      },
      beneficiaryStake,
      revocable: params.revocable,
      buyout: null,
    };

    const collateralUtxo = params.collateralUtxo ?? (await this.pickCollateral());

    const build = (fee: bigint) => {
      const changeAmount = treasuryContinuation(params.treasuryUtxo, outflow, fee);
      const spendParts = flattenParts(
        walletSpendParts({
          script: this.walletScript,
          walletUtxo: params.treasuryUtxo,
          settingsUtxo: params.walletSettingsUtxo,
          datum: this.walletDatum,
          payoutAddress: this.walletAddress,
          payoutAmount: [],
          changeAmount,
          signers: params.signerKeyHashes,
          spenderScripts: this.spenderScripts,
        }),
      );
      const placeholder = spendParts.filter(
        (part) => part.kind === "output" && part.label === undefined,
      );
      if (placeholder.length !== 1) {
        throw new Error(
          "Unexpected walletSpendParts shape: expected one unlabelled payout output",
        );
      }
      const parts: PartEntry[] = [
        ...spendParts.filter((part) => part !== placeholder[0]),
        output({
          address: this.liquivestStreamAddress,
          value: streamValue,
          datum: { type: "inline", data: streamDatumToData(streamDatum) },
        }),
        collateral({ utxo: collateralUtxo, label: "collateral" }),
      ];
      return this.builder.build(parts, {
        payer: this.wallet,
        fee,
        canSelect: () => false,
      });
    };

    return fundingFee(build, BigInt(this.maxFeeLovelace));
  }
}

export async function launchWalletConfigSettings(params: {
  provider: GiftCardProvider;
  wallet: TxWallet;
  network: NetworkInput;
  members: string[];
  threshold: number;
  /** Governing credential (key or Native Script Multisig). Mainnet requires 'script'. */
  authCredential?: Credential;
  applyDelay?: number;
}): Promise<{ built: BuiltTx; policyId: string; tokenName: string; address: string }> {
  const networkId = networkConfig(params.network).networkId === 1 ? 1 : 0;
  const isMainnet = params.network === "mainnet" || networkId === 1;
  const applyDelay = params.applyDelay ?? 0;
  if (isMainnet && params.authCredential?.kind !== "script") {
    throw new Error(
      "Mainnet WalletConfig deployment requires authCredential with kind 'script' (Native Script Multisig)",
    );
  }
  if (isMainnet && applyDelay < MAINNET_MIN_APPLY_DELAY_MS) {
    throw new Error(
      `Mainnet WalletConfig deployment requires applyDelay >= ${MAINNET_MIN_APPLY_DELAY_MS} ms (24 hours); got ${applyDelay}`,
    );
  }
  const builder = new TxBuilder({
    network: params.network,
    provider: params.provider,
  });
  const { utxos, changeAddress } = await builder.readPayer(params.wallet);
  const seedUtxo = utxos[0];
  if (!seedUtxo) {
    throw new Error("Wallet has no UTxOs to seed WalletConfig settings");
  }
  // launchParts mints SETTINGS_TOKEN_NAME, so the script parameters must use
  // the same name; any other name makes the mint redeemer fail on-chain.
  const tokenName = SETTINGS_TOKEN_NAME;
  const { pubKeyHash } = deserializeAddress(changeAddress);
  if (!pubKeyHash) {
    throw new Error("Wallet change address has no payment key hash");
  }
  const authCredential: Credential =
    params.authCredential ?? { kind: "key", hash: pubKeyHash };
  // The reference `settings` validator, not `settings_typed`: a WalletConfig
  // value is `Constr 0 [members, threshold]` and the typed fork only admits a
  // single-field constructor, so a typed launch fails the mint redeemer.
  const script = settingsScript({
    seedUtxo: { txHash: seedUtxo.txHash, outputIndex: seedUtxo.outputIndex },
    proposeAuth: authCredential,
    applyAuth: authCredential,
    applyDelay,
    settingsTokenName: tokenName,
  });
  const policyId = resolveScriptHash(script.code, script.version);
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seedUtxo),
    datum: {
      current: walletConfigToData({
        members: params.members,
        threshold: params.threshold,
      }),
      next: null,
      nextApply: null,
    },
    applyAuth: authCredential,
    networkId,
    minUtxoLovelace: SETTINGS_MIN_UTXO_LOVELACE,
  });
  const built = await builder.build(parts, { payer: params.wallet });
  return {
    built,
    policyId,
    tokenName,
    address: settingsScriptAddress(script, networkId),
  };
}
