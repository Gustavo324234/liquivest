import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  ForgeScript,
  guard,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  mOutputReference,
  type NativeScript,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  serializePlutusScript,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  slotStart,
  type VestingDatum,
  vestingDatumToData,
  vestedQuantity,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import { chainTime, decodeSettings, type LiquiVestParams } from "./settings.js";

export type Blueprint = {
  validators: Array<{ title: string; compiledCode: string; [key: string]: unknown }>;
  [key: string]: unknown;
};

export function findValidator(bp: Blueprint | null, suffix: string): string {
  if (!bp) throw new Error("No blueprint bundled");
  const v = bp.validators.find(
    (entry) => entry.title === suffix || entry.title.endsWith(`.${suffix}`),
  );
  if (!v) {
    const known = bp.validators.map((x) => x.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return v.compiledCode;
}

export const MIN_FEE_UTXO_LOVELACE = 1_500_000n;
export const MIN_BUYOUT_ASK_LOVELACE = 5_000_000n;
/**
 * Lovelace on a Settings launch output. It holds an NFT and an inline datum,
 * so the ledger's min-UTxO is above the 1.5 ADA fee floor (about 1.54 ADA on a
 * devnet), and the contracts-library default of 1.5 ADA fails the tx builder.
 */
export const SETTINGS_MIN_UTXO_LOVELACE = 3_000_000n;
/**
 * Lovelace attached to the output that carries a native-token stream: an
 * output with assets and an inline datum needs about 2.03 ADA on a devnet, so
 * the 2 ADA default fails the tx builder.
 */
export const DEFAULT_TOKEN_COMPANION_LOVELACE = 3_000_000n;

export type GiftCardProvider = IFetcher & ISubmitter & IEvaluator;

export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * Secondary-market ask terms for an irrevocable LiquiVest stream.
 * Encodes as `Constr 0 [ask_policy, ask_name, ask_amount, deadline]`.
 */
export type BuyoutTerms = {
  /** "" for ADA, or 56-char hex policy ID for a native token. */
  askPolicy: string;
  /** "" for ADA, or hex asset name for a native token. */
  askName: string;
  /** >= 5_000_000 for ADA; > 0 for native token. */
  askAmount: bigint;
  /** Optional POSIX ms deadline (must be <= schedule.endTime). */
  deadline: number | null;
};

/**
 * Inline datum locked with every LiquiVest stream UTxO.
 * Encodes as `Constr 0 [schedule, beneficiary_stake, revocable, buyout]`.
 */
export type StreamDatum = {
  schedule: VestingDatum;
  /** Optional inline stake credential of the beneficiary. */
  beneficiaryStake: Credential | null;
  revocable: boolean;
  buyout: BuyoutTerms | null;
};

export type VestedAssetInput = {
  policyId: string;
  assetName: string;
  quantity: bigint;
};

export type CreateStreamParams = {
  beneficiaryAddress: string;
  /** Pure ADA vesting amount. Ignored when `asset` is provided. */
  amountLovelace?: bigint;
  /** Single vesting asset (ADA or native token). */
  asset?: VestedAssetInput;
  /** Companion min-ADA for native-token streams (default 2_000_000n). */
  companionLovelace?: bigint;
  startTimeMs: number;
  endTimeMs: number;
  recoveryTimeMs?: number;
  revocable: boolean;
  preserveCallerStake?: boolean;
  /** Explicit locker credential (e.g., Native Script Multisig). Defaults to payer payment credential. */
  locker?: Credential;
};

export type ReferenceScriptRef =
  | UTxO
  | { txHash: string; outputIndex: number };

export function isAdaAsset(policyId: string, assetName: string): boolean {
  return (
    (policyId === "" || policyId === "lovelace") &&
    (assetName === "" || assetName === "lovelace")
  );
}

export function unitOf(policyId: string, assetName: string): string {
  return isAdaAsset(policyId, assetName) ? "lovelace" : `${policyId}${assetName}`;
}

function amountOf(utxo: UTxO, policyId: string, assetName: string): bigint {
  const unit = unitOf(policyId, assetName);
  const found = utxo.output.amount.find((a) => a.unit === unit);
  return found ? BigInt(found.quantity) : 0n;
}

function upsertAmount(
  amount: { unit: string; quantity: string }[],
  unit: string,
  quantity: bigint,
): { unit: string; quantity: string }[] {
  const idx = amount.findIndex((a) => a.unit === unit);
  if (quantity <= 0n) {
    if (idx >= 0) return amount.filter((_, i) => i !== idx);
    return amount;
  }
  if (idx >= 0) {
    return amount.map((a, i) => (i === idx ? { ...a, quantity: quantity.toString() } : a));
  }
  return [...amount, { unit, quantity: quantity.toString() }];
}

export type DecodedStream = {
  utxo: UTxO;
  datum: StreamDatum;
  lovelace: bigint;
};

export type LiquiVestContractConfig = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
  /**
   * Optional CIP-33 Reference Script UTxO holding `stream.spend`.
   * When provided, all spends reference it on-chain (0 bytes inline);
   * when omitted, spends fall back to attaching `stream.spend` inline.
   */
  referenceScriptUtxo?: ReferenceScriptRef;
};

export function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const unit = settings.policyId + settings.tokenName;
  return fetcher
    .fetchAddressUTxOs(settings.address, unit)
    .then((utxos) => utxos[0]);
}

/**
 * Exact integer ceiling fee split matching on-chain `compute_fee_split`:
 * - `rawFee = (amount * buyoutFeeBps + 9_999) / 10_000`
 * - If `buyoutFeeBps == 0`: `fee = 0`, `sellerNet = amount`
 * - If ADA and `buyoutFeeBps > 0`: `fee = max(rawFee, 1_500_000)`
 * - If native token and `buyoutFeeBps > 0`: `fee = max(rawFee, 1)`
 */
export function computeFeeSplit(
  amount: bigint,
  isAda: boolean,
  buyoutFeeBps: number,
): { fee: bigint; sellerNet: bigint } {
  if (buyoutFeeBps === 0) {
    return { fee: 0n, sellerNet: amount };
  }
  const rawFee = (amount * BigInt(buyoutFeeBps) + 9_999n) / 10_000n;
  const floor = isAda ? MIN_FEE_UTXO_LOVELACE : 1n;
  const fee = rawFee < floor ? floor : rawFee;
  return { fee, sellerNet: amount - fee };
}

/** Convenience alias for ADA buyout/settlement fee split. */
export function computeBuyoutSplit(
  priceLovelace: bigint,
  buyoutFeeBps: number,
): { fee: bigint; sellerNet: bigint } {
  return computeFeeSplit(priceLovelace, true, buyoutFeeBps);
}

/** Encode `Option<StakeCredential>` (`Some(Inline(cred))` or `None`). */
export function stakeCredentialToData(stake: Credential | null): Data {
  if (stake === null) return mConStr1([]);
  return mConStr0([mConStr0([credentialToData(stake)])]);
}

/** Encode `BuyoutTerms` (`Constr 0 [ask_policy, ask_name, ask_amount, deadline]`). */
export function buyoutTermsToData(terms: BuyoutTerms): Data {
  return mConStr0([
    terms.askPolicy,
    terms.askName,
    terms.askAmount,
    terms.deadline !== null ? mConStr0([terms.deadline]) : mConStr1([]),
  ]);
}

/** Encode `StreamDatum` (`Constr 0 [schedule, beneficiary_stake, revocable, buyout]`). */
export function streamDatumToData(d: StreamDatum): Data {
  return mConStr0([
    vestingDatumToData(d.schedule),
    stakeCredentialToData(d.beneficiaryStake),
    d.revocable ? mConStr1([]) : mConStr0([]),
    d.buyout !== null ? mConStr0([buyoutTermsToData(d.buyout)]) : mConStr1([]),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constrIndex(value: PlutusJson | undefined): number {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : -1;
}

function decodeCredential(value: PlutusJson | undefined): Credential {
  const idx = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if (!hash || (idx !== 0 && idx !== 1)) {
    throw new Error("Invalid Credential in StreamDatum");
  }
  return idx === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

function decodeStakeCredentialOption(value: PlutusJson | undefined): Credential | null {
  const optIdx = constrIndex(value);
  if (optIdx === 1) return null;
  if (optIdx !== 0) throw new Error("Invalid Option<StakeCredential> in StreamDatum");
  const inlineWrap = value?.fields?.[0];
  if (constrIndex(inlineWrap) !== 0) {
    throw new Error("Pointer stake credentials are not supported in StreamDatum");
  }
  return decodeCredential(inlineWrap?.fields?.[0]);
}

function decodeBuyoutOption(value: PlutusJson | undefined): BuyoutTerms | null {
  const optIdx = constrIndex(value);
  if (optIdx === 1) return null;
  if (optIdx !== 0) throw new Error("Invalid Option<BuyoutTerms> in StreamDatum");
  const termsJson = value?.fields?.[0];
  if (constrIndex(termsJson) !== 0 || (termsJson?.fields?.length ?? 0) < 4) {
    throw new Error("Invalid BuyoutTerms in StreamDatum");
  }
  const [policyJson, nameJson, amountJson, deadlineJson] = termsJson!.fields!;
  const deadlineIdx = constrIndex(deadlineJson);
  const deadline =
    deadlineIdx === 0 && deadlineJson?.fields?.[0]?.int !== undefined
      ? Number(deadlineJson.fields[0].int)
      : null;
  return {
    askPolicy: policyJson?.bytes ?? "",
    askName: nameJson?.bytes ?? "",
    askAmount: BigInt(amountJson?.int ?? 0),
    deadline,
  };
}

export function decodeStreamDatum(datumCbor: string): StreamDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constrIndex(json) !== 0 || (json.fields?.length ?? 0) < 4) {
    throw new Error("Invalid StreamDatum");
  }
  const [schedJson, benStakeJson, revocableJson, buyoutJson] = json.fields!;
  if (constrIndex(schedJson) !== 0 || (schedJson?.fields?.length ?? 0) < 6) {
    throw new Error("Invalid VestingDatum in StreamDatum");
  }
  const [benJson, lockerJson, vestingJson, startJson, endJson, recJson] =
    schedJson!.fields!;
  const vestingList = (vestingJson?.list ?? []).map((item) => {
    const [p, n, t] = item.fields ?? [];
    return {
      policyId: p?.bytes ?? "",
      assetName: n?.bytes ?? "",
      total: BigInt(t?.int ?? 0),
    };
  });
  const revFlag = constrIndex(revocableJson);
  if (revFlag !== 0 && revFlag !== 1) {
    throw new Error("Invalid revocable Bool in StreamDatum");
  }

  return {
    schedule: {
      beneficiary: decodeCredential(benJson),
      locker: decodeCredential(lockerJson),
      vesting: vestingList,
      startTime: Number(startJson?.int ?? 0),
      endTime: Number(endJson?.int ?? 0),
      recoveryTime: Number(recJson?.int ?? 0),
    },
    beneficiaryStake: decodeStakeCredentialOption(benStakeJson),
    revocable: revFlag === 1,
    buyout: decodeBuyoutOption(buyoutJson),
  };
}

/** Frozen 10-variant Plutus V3 redeemer ABI (`Constr 0..9`). */
export const streamRedeemer = {
  claim: (): Data => mConStr0([]),
  cancel: (): Data => mConStr1([]),
  revoke: (): Data => mConStr2([]),
  confirmStream: (): Data => mConStr3([]),
  listForBuyout: (terms: BuyoutTerms): Data => mConStr(4, [buyoutTermsToData(terms)]),
  cancelBuyout: (): Data => mConStr(5, []),
  buyoutStream: (
    newBeneficiary: Credential,
    newBeneficiaryStake: Credential | null = null,
  ): Data =>
    mConStr(6, [
      credentialToData(newBeneficiary),
      stakeCredentialToData(newBeneficiaryStake),
    ]),
  transferBeneficiary: (
    newBeneficiary: Credential,
    newBeneficiaryStake: Credential | null = null,
  ): Data =>
    mConStr(7, [
      credentialToData(newBeneficiary),
      stakeCredentialToData(newBeneficiaryStake),
    ]),
  splitStream: (splitBps: number): Data => mConStr(8, [splitBps]),
  mutualEarlySettle: (settleAmount: bigint): Data => mConStr(9, [settleAmount]),
};

/**
 * Extract both payment and optional inline stake credentials from a bech32 address.
 */
export function extractAddressCredentials(address: string): {
  payment: Credential;
  stake: Credential | null;
} {
  const info = deserializeAddress(address);
  let payment: Credential;
  if (info.pubKeyHash) {
    payment = { kind: "key", hash: info.pubKeyHash };
  } else if (info.scriptHash) {
    payment = { kind: "script", hash: info.scriptHash };
  } else {
    throw new Error(`Address has no payment credential: ${address}`);
  }

  let stake: Credential | null = null;
  if (info.stakeScriptCredentialHash) {
    stake = { kind: "script", hash: info.stakeScriptCredentialHash };
  } else if (info.stakeCredentialHash) {
    stake = { kind: "key", hash: info.stakeCredentialHash };
  }

  return { payment, stake };
}

/** Reconstruct a full bech32 address from payment + optional inline stake credential. */
export function buildAddressFromCredentials(
  payment: Credential,
  stake: Credential | null,
  networkId: 0 | 1,
): string {
  const addrObj =
    payment.kind === "key"
      ? pubKeyAddress(payment.hash, stake?.hash, stake?.kind === "script")
      : scriptAddress(payment.hash, stake?.hash, stake?.kind === "script");
  return serializeAddressObj(addrObj, networkId);
}

/** Build the Mesh v2 authorization part for a key or Native Script Multisig credential. */
export function authorizeCredentialPart(
  cred: Credential,
  nativeScript?: NativeScript | string,
): PartEntry {
  if (cred.kind === "key") {
    return guard.pubKey({ keyHash: cred.hash });
  }
  if (!nativeScript) {
    throw new Error(
      `Credential ${cred.hash} is a script credential; provide its NativeScript for withdraw-0 authorization`,
    );
  }
  return withdrawal.native({ script: nativeScript, amount: 0n });
}

export function lovelaceOfUtxo(utxo: UTxO): bigint {
  const ada = utxo.output.amount.find((a) => a.unit === "lovelace");
  return ada ? BigInt(ada.quantity) : 0n;
}

function isResolvedUtxo(ref: ReferenceScriptRef): ref is UTxO {
  return "output" in ref && "input" in ref;
}

export class LiquiVestContract {
  readonly provider: GiftCardProvider;
  readonly network: NetworkInput;
  readonly networkId: 0 | 1;
  readonly wallet: TxWallet;
  readonly settings: SettingsRef;
  readonly builder: TxBuilder;
  readonly streamScript: string;
  readonly streamScriptHash: string;
  private referenceScriptRef?: ReferenceScriptRef;
  private resolvedRefUtxo?: UTxO;
  private warnedRefFallback = false;

  constructor(config: LiquiVestContractConfig) {
    this.provider = config.provider;
    this.network = config.network;
    this.networkId = networkConfig(config.network).networkId === 1 ? 1 : 0;
    this.wallet = config.wallet;
    this.settings = config.settings;
    this.referenceScriptRef = config.referenceScriptUtxo;
    this.builder = new TxBuilder({
      network: config.network,
      provider: config.provider,
    });

    const compiled = findValidator(bundledBlueprint, "stream.spend");
    this.streamScript = applyParamsToScript(compiled, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    this.streamScriptHash = resolveScriptHash(this.streamScript, "V3");
  }

  /** Configure or clear the CIP-33 reference script UTxO at runtime. */
  setReferenceScriptUtxo(ref: ReferenceScriptRef | undefined): void {
    this.referenceScriptRef = ref;
    this.resolvedRefUtxo = undefined;
  }

  private async resolveReferenceScriptUtxo(): Promise<UTxO | undefined> {
    if (!this.referenceScriptRef) return undefined;
    if (this.resolvedRefUtxo) return this.resolvedRefUtxo;
    if (isResolvedUtxo(this.referenceScriptRef)) {
      this.resolvedRefUtxo = this.referenceScriptRef;
      return this.resolvedRefUtxo;
    }
    const { txHash, outputIndex } = this.referenceScriptRef;
    const utxos = await this.provider.fetchUTxOs(txHash, outputIndex);
    const found = utxos.find(
      (u) => u.input.txHash === txHash && u.input.outputIndex === outputIndex,
    );
    if (!found) {
      if (!this.warnedRefFallback) {
        console.warn(
          `CIP-33 reference script UTxO ${txHash}#${outputIndex} not found; falling back to inline script`,
        );
        this.warnedRefFallback = true;
      }
      return undefined;
    }
    this.resolvedRefUtxo = found;
    return found;
  }

  private async spendStreamPart(utxo: UTxO, redeemerData: Data): Promise<PartEntry> {
    const refUtxo = await this.resolveReferenceScriptUtxo();
    if (refUtxo) {
      return spend.plutus({
        utxo,
        script: { reference: refUtxo },
        redeemer: { data: redeemerData },
      });
    }
    return spend.plutus({
      utxo,
      script: { code: this.streamScript, version: "V3" },
      redeemer: { data: redeemerData },
    });
  }

  /**
   * Publishes `stream.spend` as a CIP-33 Reference Script UTxO on-chain.
   * Subsequent spends configured with `referenceScriptUtxo` attach 0 script bytes.
   *
   * `recipientAddress` MUST be a native-script multisig address or a script
   * that never validates ? never the operational payer wallet, which might
   * spend the reference UTxO and break all future spends. Required on mainnet.
   */
  async deployReferenceScript(params?: {
    recipientAddress?: string;
    lovelace?: bigint;
  }): Promise<BuiltTx> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const recipientAddress = params?.recipientAddress?.trim();
    const address = recipientAddress ?? changeAddress;
    if (this.networkId === 1) {
      if (!recipientAddress) {
        throw new Error(
          "Mainnet deployReferenceScript requires recipientAddress (native multisig or never-validating script)",
        );
      }
      if (address === changeAddress) {
        throw new Error(
          "Mainnet recipientAddress must differ from the payer changeAddress (never use the operational wallet)",
        );
      }
    }
    // A ~6-9 KB Plutus V3 reference script requires ~30-45 ADA min-UTxO; Mesh fills if omitted,
    // or caller may pass an explicit lovelace amount.
    const value =
      params?.lovelace !== undefined
        ? [{ unit: "lovelace", quantity: params.lovelace.toString() }]
        : [{ unit: "lovelace", quantity: "45000000" }];

    const parts: PartEntry[] = [
      output({
        address,
        value,
        scriptRef: { code: this.streamScript, version: "V3" },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  getStreamAddress(stakeCredentialHash?: string, isScriptStake = false): string {
    return serializePlutusScript(
      { code: this.streamScript, version: "V3" },
      stakeCredentialHash,
      this.networkId,
      isScriptStake,
    ).address;
  }

  decodeStreamUtxo(utxo: UTxO): DecodedStream {
    if (!utxo.output.plutusData) {
      throw new Error("Stream UTxO has no inline datum");
    }
    return {
      utxo,
      datum: decodeStreamDatum(utxo.output.plutusData),
      lovelace: lovelaceOfUtxo(utxo),
    };
  }

  async resolveFeeCollectorAddress(provided?: string): Promise<{ address: string }> {
    const settingsRef = await this.fetchSettingsRef();
    const expected = settingsRef.params.feeCollector;
    if (provided?.trim() && provided.trim() !== expected) {
      throw new Error(
        `feeCollectorAddress (${provided.trim()}) does not match on-chain ProtocolSettings (${expected})`,
      );
    }
    return { address: expected };
  }

  resolveSellerAddress(datum: StreamDatum, provided?: string): string {
    const expected = buildAddressFromCredentials(
      datum.schedule.beneficiary,
      datum.beneficiaryStake,
      this.networkId,
    );
    if (provided?.trim() && provided.trim() !== expected) {
      throw new Error(
        `sellerAddress (${provided.trim()}) does not match StreamDatum beneficiary address (${expected})`,
      );
    }
    return expected;
  }

  async fetchStreams(stakeCredentialHash?: string, isScriptStake = false): Promise<DecodedStream[]> {
    const addr = this.getStreamAddress(stakeCredentialHash, isScriptStake);
    const utxos = await this.provider.fetchAddressUTxOs(addr);
    const results: DecodedStream[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      try {
        results.push(this.decodeStreamUtxo(utxo));
      } catch {
        // Ignore non-stream UTxOs
      }
    }
    return results;
  }

  private async fetchSettingsRef(): Promise<{
    utxo: UTxO;
    params: LiquiVestParams;
  }> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (!utxo || !utxo.output.plutusData) {
      throw new Error("Settings UTxO not found on chain");
    }
    const { state } = decodeSettings(utxo.output.plutusData, this.networkId);
    return { utxo, params: state.current };
  }

  private validateAndNormalizeStreamParams(params: CreateStreamParams) {
    if (!Number.isFinite(params.startTimeMs) || !Number.isFinite(params.endTimeMs)) {
      throw new Error("startTimeMs and endTimeMs must be finite numbers");
    }
    if (!Number.isInteger(params.startTimeMs) || !Number.isInteger(params.endTimeMs)) {
      throw new Error("startTimeMs and endTimeMs must be integer milliseconds");
    }
    if (params.startTimeMs >= params.endTimeMs) {
      throw new Error("startTimeMs must be before endTimeMs");
    }
    const recoveryTimeMs =
      params.recoveryTimeMs ?? params.endTimeMs + 365 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(recoveryTimeMs) || !Number.isInteger(recoveryTimeMs)) {
      throw new Error("recoveryTimeMs must be an integer millisecond timestamp");
    }
    if (recoveryTimeMs <= params.endTimeMs) {
      throw new Error("recoveryTimeMs must be after endTimeMs");
    }

    const rawAsset: VestedAssetInput = params.asset
      ? {
          policyId: params.asset.policyId === "lovelace" ? "" : params.asset.policyId,
          assetName: params.asset.assetName === "lovelace" ? "" : params.asset.assetName,
          quantity: params.asset.quantity,
        }
      : { policyId: "", assetName: "", quantity: params.amountLovelace ?? 0n };

    if (rawAsset.quantity <= 0n) {
      throw new Error("Vesting asset quantity must be > 0");
    }

    const isAda = isAdaAsset(rawAsset.policyId, rawAsset.assetName);
    if (isAda && rawAsset.quantity < MIN_FEE_UTXO_LOVELACE) {
      throw new Error(
        `ADA vesting amount must be at least ${MIN_FEE_UTXO_LOVELACE.toString()} lovelace (min UTxO)`,
      );
    }

    let beneficiaryCreds: { payment: Credential; stake: Credential | null };
    try {
      beneficiaryCreds = extractAddressCredentials(params.beneficiaryAddress);
    } catch {
      throw new Error("beneficiaryAddress is invalid or missing a payment credential");
    }

    return {
      recoveryTimeMs,
      asset: rawAsset,
      isAda,
      beneficiary: beneficiaryCreds.payment,
      beneficiaryStake: beneficiaryCreds.stake,
    };
  }

  private buildStreamOutputPart(
    params: CreateStreamParams,
    locker: Credential,
    callerStake: Credential | null,
  ): PartEntry {
    const { recoveryTimeMs, asset, isAda, beneficiary, beneficiaryStake } =
      this.validateAndNormalizeStreamParams(params);

    const preserveStake = params.preserveCallerStake ?? true;
    const stake = preserveStake ? callerStake : null;
    const streamAddr = this.getStreamAddress(stake?.hash, stake?.kind === "script");

    const datum: StreamDatum = {
      schedule: {
        beneficiary,
        locker,
        vesting: [
          {
            policyId: asset.policyId,
            assetName: asset.assetName,
            total: asset.quantity,
          },
        ],
        startTime: params.startTimeMs,
        endTime: params.endTimeMs,
        recoveryTime: recoveryTimeMs,
      },
      beneficiaryStake,
      revocable: params.revocable,
      buyout: null,
    };

    const companionLovelace = params.companionLovelace ?? DEFAULT_TOKEN_COMPANION_LOVELACE;
    const value = isAda
      ? [{ unit: "lovelace", quantity: asset.quantity.toString() }]
      : [
          { unit: "lovelace", quantity: companionLovelace.toString() },
          { unit: unitOf(asset.policyId, asset.assetName), quantity: asset.quantity.toString() },
        ];

    return output({
      address: streamAddr,
      value,
      datum: { type: "inline", data: streamDatumToData(datum) },
    });
  }

  async createStream(params: CreateStreamParams): Promise<BuiltTx> {
    this.validateAndNormalizeStreamParams(params);
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const caller = extractAddressCredentials(changeAddress);
    const locker = params.locker ?? caller.payment;
    const part = this.buildStreamOutputPart(params, locker, caller.stake);
    return this.builder.build([part], { payer: this.wallet });
  }

  /**
   * Creates multiple independent single-asset stream UTxOs atomically in a single
   * Cardano transaction (eUTxO batch payroll / multi-asset grants).
   */
  async createBatchStreams(items: CreateStreamParams[]): Promise<BuiltTx> {
    if (items.length === 0) {
      throw new Error("At least one stream item is required for batch payroll");
    }
    for (const item of items) {
      this.validateAndNormalizeStreamParams(item);
    }
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const caller = extractAddressCredentials(changeAddress);
    const parts = items.map((item) =>
      this.buildStreamOutputPart(item, item.locker ?? caller.payment, caller.stake),
    );
    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * Mints demo native tokens (default: 10,000 tUSDM) directly to the connected
   * wallet using a one-signature native policy.
   */
  async mintDemoToken(params?: {
    assetName?: string;
    quantity?: bigint;
  }): Promise<{ tx: BuiltTx; policyId: string; assetNameHex: string; unit: string }> {
    const assetName = params?.assetName ?? "tUSDM";
    const quantity = params?.quantity ?? 10_000n;
    if (quantity <= 0n) throw new Error("quantity must be > 0");
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const forgingScript = ForgeScript.withOneSignature(changeAddress);
    const policyId = resolveScriptHash(forgingScript);
    const assetNameHex = stringToHex(assetName);
    const unit = `${policyId}${assetNameHex}`;
    const parts: PartEntry[] = [
      mint.native({
        script: forgingScript,
        assets: { [assetNameHex]: quantity },
      }),
      output({
        address: changeAddress,
        value: [
          { unit: "lovelace", quantity: "2000000" },
          { unit, quantity: quantity.toString() },
        ],
      }),
    ];
    const tx = await this.builder.build(parts, { payer: this.wallet });
    return { tx, policyId, assetNameHex, unit };
  }

  async claimStream(params: {
    streamUtxo: UTxO;
    validFromMs?: number;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const asset = datum.schedule.vesting[0];
    if (!asset) throw new Error("StreamDatum has no vesting asset");

    const rawNow = params.validFromMs ?? (await chainTime(this.provider));
    const alignedStart = slotStart(this.builder, rawNow);
    const validUntil = alignedStart + 180_000;

    const parts: PartEntry[] = [
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.claim()),
      authorizeCredentialPart(datum.schedule.beneficiary, params.beneficiaryNativeScript),
      validity({ from: alignedStart, until: validUntil }),
    ];

    if (alignedStart < datum.schedule.endTime) {
      const vested = vestedQuantity(
        asset.total,
        datum.schedule.startTime,
        datum.schedule.endTime,
        alignedStart,
      );
      const remaining = asset.total - vested;
      const inUtxo = amountOf(params.streamUtxo, asset.policyId, asset.assetName);
      const keep = remaining < inUtxo ? remaining : inUtxo;

      let value: { unit: string; quantity: string }[] = [];
      if (keep > 0n) {
        value = upsertAmount(value, unitOf(asset.policyId, asset.assetName), keep);
      }
      const currentAda = BigInt(value.find((a) => a.unit === "lovelace")?.quantity ?? "0");
      if (value.length > 0 && currentAda < MIN_FEE_UTXO_LOVELACE) {
        const inAda = amountOf(params.streamUtxo, "", "");
        const bump = inAda < MIN_FEE_UTXO_LOVELACE ? inAda : MIN_FEE_UTXO_LOVELACE;
        if (bump > currentAda) value = upsertAmount(value, "lovelace", bump);
      }
      if (value.length > 0) {
        parts.push(
          output({
            address: params.streamUtxo.output.address,
            value,
            datum: { type: "inline", data: streamDatumToData(datum) },
          }),
        );
      }
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async claimStreams(params: {
    streamUtxos: UTxO[];
    validFromMs?: number;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    if (params.streamUtxos.length === 0) {
      throw new Error("At least one stream UTxO is required for batch claim");
    }
    const rawNow = params.validFromMs ?? (await chainTime(this.provider));
    const alignedStart = slotStart(this.builder, rawNow);

    const parts: PartEntry[] = [
      validity({ from: alignedStart, until: alignedStart + 180_000 }),
    ];
    const seenAuth = new Set<string>();

    for (const streamUtxo of params.streamUtxos) {
      const { datum } = this.decodeStreamUtxo(streamUtxo);
      const asset = datum.schedule.vesting[0];
      if (!asset) throw new Error("StreamDatum has no vesting asset");

      const authKey = `${datum.schedule.beneficiary.kind}:${datum.schedule.beneficiary.hash}`;
      if (!seenAuth.has(authKey)) {
        seenAuth.add(authKey);
        parts.push(
          authorizeCredentialPart(
            datum.schedule.beneficiary,
            params.beneficiaryNativeScript,
          ),
        );
      }
      parts.push(await this.spendStreamPart(streamUtxo, streamRedeemer.claim()));
      if (alignedStart < datum.schedule.endTime) {
        const vested = vestedQuantity(
          asset.total,
          datum.schedule.startTime,
          datum.schedule.endTime,
          alignedStart,
        );
        const remaining = asset.total - vested;
        const inUtxo = amountOf(streamUtxo, asset.policyId, asset.assetName);
        const keep = remaining < inUtxo ? remaining : inUtxo;

        let value: { unit: string; quantity: string }[] = [];
        if (keep > 0n) {
          value = upsertAmount(value, unitOf(asset.policyId, asset.assetName), keep);
        }
        const currentAda = BigInt(value.find((a) => a.unit === "lovelace")?.quantity ?? "0");
        if (value.length > 0 && currentAda < MIN_FEE_UTXO_LOVELACE) {
          const inAda = amountOf(streamUtxo, "", "");
          const bump = inAda < MIN_FEE_UTXO_LOVELACE ? inAda : MIN_FEE_UTXO_LOVELACE;
          if (bump > currentAda) value = upsertAmount(value, "lovelace", bump);
        }
        if (value.length > 0) {
          parts.push(
            output({
              address: streamUtxo.output.address,
              value,
              datum: { type: "inline", data: streamDatumToData(datum) },
            }),
          );
        }
      }
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async cancelStream(params: {
    streamUtxo: UTxO;
    beneficiaryAddress?: string;
    nowMs?: number;
    lockerNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const asset = datum.schedule.vesting[0];
    if (!asset) throw new Error("StreamDatum has no vesting asset");

    const now = params.nowMs ?? (await chainTime(this.provider));
    if (now <= datum.schedule.recoveryTime) {
      throw new Error("Stream cannot be cancelled before recoveryTime");
    }
    const validFrom = Math.max(
      slotStart(this.builder, now),
      datum.schedule.recoveryTime + 1_000,
    );
    const validUntil = validFrom + 120_000;

    const vestedAtUb = vestedQuantity(
      asset.total,
      datum.schedule.startTime,
      datum.schedule.endTime,
      validUntil,
    );
    const unvested = asset.total - vestedAtUb;
    const inUtxo = amountOf(params.streamUtxo, asset.policyId, asset.assetName);
    const rawOwed = inUtxo > unvested ? inUtxo - unvested : 0n;
    const owed = rawOwed > vestedAtUb ? vestedAtUb : rawOwed;

    const parts: PartEntry[] = [
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.cancel()),
      authorizeCredentialPart(datum.schedule.locker, params.lockerNativeScript),
      validity({ from: validFrom, until: validUntil }),
    ];

    if (owed > 0n) {
      const beneficiaryAddress = this.resolveSellerAddress(datum, params.beneficiaryAddress);
      const ownRefData = mOutputReference(
        params.streamUtxo.input.txHash,
        params.streamUtxo.input.outputIndex,
      );
      const isAda = isAdaAsset(asset.policyId, asset.assetName);
      const payoutValue = isAda
        ? [
            {
              unit: "lovelace",
              quantity: (owed < MIN_FEE_UTXO_LOVELACE ? MIN_FEE_UTXO_LOVELACE : owed).toString(),
            },
          ]
        : [
            { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
            { unit: unitOf(asset.policyId, asset.assetName), quantity: owed.toString() },
          ];
      parts.push(
        output({
          address: beneficiaryAddress,
          value: payoutValue,
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async revokeStream(params: {
    streamUtxo: UTxO;
    beneficiaryAddress?: string;
    nowMs?: number;
    lockerNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const asset = datum.schedule.vesting[0];
    if (!asset) throw new Error("StreamDatum has no vesting asset");
    const beneficiaryAddress = this.resolveSellerAddress(datum, params.beneficiaryAddress);

    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const validFrom = slotStart(this.builder, now);
    const windowMs = Math.min(120_000, settingsRef.params.maxValidityMs);
    const validUntil = validFrom + windowMs;

    const vestedAtUb = vestedQuantity(
      asset.total,
      datum.schedule.startTime,
      datum.schedule.endTime,
      validUntil,
    );
    const unvested = asset.total - vestedAtUb;
    const inUtxo = amountOf(params.streamUtxo, asset.policyId, asset.assetName);
    const rawOwed = inUtxo > unvested ? inUtxo - unvested : 0n;
    const owed = rawOwed > vestedAtUb ? vestedAtUb : rawOwed;

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.revoke()),
      authorizeCredentialPart(datum.schedule.locker, params.lockerNativeScript),
      validity({ from: validFrom, until: validUntil }),
    ];

    if (owed > 0n) {
      const isAda = isAdaAsset(asset.policyId, asset.assetName);
      const payoutValue = isAda
        ? [
            {
              unit: "lovelace",
              quantity: (owed < MIN_FEE_UTXO_LOVELACE ? MIN_FEE_UTXO_LOVELACE : owed).toString(),
            },
          ]
        : [
            { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
            { unit: unitOf(asset.policyId, asset.assetName), quantity: owed.toString() },
          ];
      parts.push(
        output({
          address: beneficiaryAddress,
          value: payoutValue,
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async confirmStream(params: {
    streamUtxo: UTxO;
    lockerNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const nextDatum: StreamDatum = {
      ...datum,
      revocable: false,
      buyout: null,
    };
    const parts: PartEntry[] = [
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.confirmStream()),
      authorizeCredentialPart(datum.schedule.locker, params.lockerNativeScript),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async listForBuyout(params: {
    streamUtxo: UTxO;
    /** Ask amount in ADA (shorthand when askPolicy/askName are omitted). */
    askLovelace?: bigint;
    /** Explicit multi-asset ask terms. */
    askPolicy?: string;
    askName?: string;
    askAmount?: bigint;
    /** Optional POSIX ms offer expiry (must be <= schedule.endTime). */
    deadline?: number;
    nowMs?: number;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const askPolicy = params.askPolicy ?? "";
    const askName = params.askName ?? "";
    const askAmount = params.askAmount ?? params.askLovelace ?? 0n;
    const isAda = isAdaAsset(askPolicy, askName);

    if (isAda && askAmount < MIN_BUYOUT_ASK_LOVELACE) {
      throw new Error(
        `ADA buyout ask must be at least ${MIN_BUYOUT_ASK_LOVELACE.toString()} lovelace (5 ADA)`,
      );
    }
    if (!isAda && askAmount <= 0n) {
      throw new Error("Token buyout ask amount must be > 0");
    }
    if (params.deadline !== undefined && params.deadline > datum.schedule.endTime) {
      throw new Error("Buyout deadline must be <= schedule.endTime");
    }

    const terms: BuyoutTerms = {
      askPolicy: isAda ? "" : askPolicy,
      askName: isAda ? "" : askName,
      askAmount,
      deadline: params.deadline ?? null,
    };

    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const cap =
      terms.deadline !== null
        ? Math.min(terms.deadline, datum.schedule.endTime)
        : datum.schedule.endTime;
    const until = Math.min(from + 180_000, cap);
    if (until < from) {
      throw new Error("Stream has already reached endTime or deadline");
    }

    const nextDatum: StreamDatum = {
      ...datum,
      buyout: terms,
    };
    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.listForBuyout(terms)),
      authorizeCredentialPart(datum.schedule.beneficiary, params.beneficiaryNativeScript),
      validity({ from, until }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async cancelBuyout(params: {
    streamUtxo: UTxO;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const nextDatum: StreamDatum = {
      ...datum,
      buyout: null,
    };
    const parts: PartEntry[] = [
      await this.spendStreamPart(params.streamUtxo, streamRedeemer.cancelBuyout()),
      authorizeCredentialPart(datum.schedule.beneficiary, params.beneficiaryNativeScript),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async transferBeneficiary(params: {
    streamUtxo: UTxO;
    newBeneficiary: Credential;
    newBeneficiaryStake?: Credential | null;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.revocable) {
      throw new Error("Confirm the stream irrevocable before transferring beneficiary");
    }
    if (datum.buyout !== null) {
      throw new Error("Cancel the buyout listing before transferring");
    }
    const newStake = params.newBeneficiaryStake ?? null;
    const nextDatum: StreamDatum = {
      ...datum,
      schedule: { ...datum.schedule, beneficiary: params.newBeneficiary },
      beneficiaryStake: newStake,
    };
    const parts: PartEntry[] = [
      await this.spendStreamPart(
        params.streamUtxo,
        streamRedeemer.transferBeneficiary(params.newBeneficiary, newStake),
      ),
      authorizeCredentialPart(datum.schedule.beneficiary, params.beneficiaryNativeScript),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async buyoutStream(params: {
    streamUtxo: UTxO;
    sellerAddress?: string;
    feeCollectorAddress?: string;
    newBeneficiaryCredential?: Credential;
    newBeneficiaryStake?: Credential | null;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.buyout === null) {
      throw new Error("Stream is not listed for buyout");
    }
    const terms = datum.buyout;
    const settingsRef = await this.fetchSettingsRef();
    const sellerAddress = this.resolveSellerAddress(datum, params.sellerAddress);
    const feeCollector = await this.resolveFeeCollectorAddress(params.feeCollectorAddress);
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const buyerCreds = extractAddressCredentials(changeAddress);
    const newBeneficiary = params.newBeneficiaryCredential ?? buyerCreds.payment;
    const newBeneficiaryStake =
      params.newBeneficiaryStake !== undefined
        ? params.newBeneficiaryStake
        : buyerCreds.stake;

    const isAda = isAdaAsset(terms.askPolicy, terms.askName);
    const { fee, sellerNet } = computeFeeSplit(
      terms.askAmount,
      isAda,
      settingsRef.params.buyoutFeeBps,
    );

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const nextDatum: StreamDatum = {
      schedule: { ...datum.schedule, beneficiary: newBeneficiary },
      beneficiaryStake: newBeneficiaryStake,
      revocable: false,
      buyout: null,
    };

    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const effectiveCap =
      terms.deadline !== null
        ? Math.min(terms.deadline, datum.schedule.endTime)
        : datum.schedule.endTime;
    const until = Math.min(from + 120_000, effectiveCap);
    if (until < from) {
      throw new Error("Buyout offer has expired or stream has matured");
    }

    const makePaymentValue = (qty: bigint) =>
      isAda
        ? [{ unit: "lovelace", quantity: qty.toString() }]
        : [
            { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
            { unit: unitOf(terms.askPolicy, terms.askName), quantity: qty.toString() },
          ];

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      await this.spendStreamPart(
        params.streamUtxo,
        streamRedeemer.buyoutStream(newBeneficiary, newBeneficiaryStake),
      ),
      validity({ from, until }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];

    if (sellerAddress === feeCollector.address) {
      parts.push(
        output({
          address: sellerAddress,
          value: makePaymentValue(sellerNet + fee),
          datum: { type: "inline", data: ownRefData },
        }),
      );
    } else {
      parts.push(
        output({
          address: sellerAddress,
          value: makePaymentValue(sellerNet),
          datum: { type: "inline", data: ownRefData },
        }),
      );
      if (fee > 0n) {
        parts.push(
          output({
            address: feeCollector.address,
            value: makePaymentValue(fee),
            datum: { type: "inline", data: ownRefData },
          }),
        );
      }
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * Splits an active, unlisted stream into two independent parallel eUTxO child streams.
   * splitBps must be an integer between 1000 (10%) and 9000 (90%).
   */
  async splitStream(params: {
    streamUtxo: UTxO;
    splitBps: number;
    signerRole?: "locker" | "beneficiary";
    signerNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    if (!Number.isInteger(params.splitBps) || params.splitBps < 1000 || params.splitBps > 9000) {
      throw new Error("splitBps must be an integer between 1000 (10%) and 9000 (90%)");
    }
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.buyout !== null) {
      throw new Error("Cannot split a stream while it is listed for buyout");
    }
    const asset = datum.schedule.vesting[0];
    if (!asset) throw new Error("StreamDatum has no vesting asset");

    let signerCred: Credential;
    if (!datum.revocable) {
      if (params.signerRole === "locker") {
        throw new Error("Only the beneficiary can split an irrevocable stream");
      }
      signerCred = datum.schedule.beneficiary;
    } else if (params.signerRole === "locker") {
      signerCred = datum.schedule.locker;
    } else if (params.signerRole === "beneficiary") {
      signerCred = datum.schedule.beneficiary;
    } else {
      const { changeAddress } = await this.builder.readPayer(this.wallet);
      const caller = extractAddressCredentials(changeAddress).payment;
      if (
        caller.kind === datum.schedule.locker.kind &&
        caller.hash === datum.schedule.locker.hash
      ) {
        signerCred = datum.schedule.locker;
      } else {
        signerCred = datum.schedule.beneficiary;
      }
    }

    const bps = BigInt(params.splitBps);
    const totalA = (asset.total * bps) / 10_000n;
    const totalB = asset.total - totalA;
    if (totalA <= 0n || totalB <= 0n) {
      throw new Error("Split amounts must be positive");
    }

    const datumA: StreamDatum = {
      schedule: {
        ...datum.schedule,
        vesting: [{ ...asset, total: totalA }],
      },
      beneficiaryStake: datum.beneficiaryStake,
      revocable: datum.revocable,
      buyout: null,
    };
    const datumB: StreamDatum = {
      schedule: {
        ...datum.schedule,
        vesting: [{ ...asset, total: totalB }],
      },
      beneficiaryStake: datum.beneficiaryStake,
      revocable: datum.revocable,
      buyout: null,
    };

    const valueA: Array<{ unit: string; quantity: string }> = [];
    const valueB: Array<{ unit: string; quantity: string }> = [];
    for (const entry of params.streamUtxo.output.amount) {
      const inQty = BigInt(entry.quantity);
      const minA = (inQty * bps) / 10_000n;
      const minB = inQty - minA;
      if (entry.unit === "lovelace") {
        const outA = minA > MIN_FEE_UTXO_LOVELACE ? minA : MIN_FEE_UTXO_LOVELACE;
        const outB = minB > MIN_FEE_UTXO_LOVELACE ? minB : MIN_FEE_UTXO_LOVELACE;
        valueA.push({ unit: "lovelace", quantity: outA.toString() });
        valueB.push({ unit: "lovelace", quantity: outB.toString() });
      } else {
        valueA.push({ unit: entry.unit, quantity: minA.toString() });
        valueB.push({ unit: entry.unit, quantity: minB.toString() });
      }
    }

    const parts: PartEntry[] = [
      await this.spendStreamPart(
        params.streamUtxo,
        streamRedeemer.splitStream(params.splitBps),
      ),
      authorizeCredentialPart(signerCred, params.signerNativeScript),
      output({
        address: params.streamUtxo.output.address,
        value: valueA,
        datum: { type: "inline", data: streamDatumToData(datumA) },
      }),
      output({
        address: params.streamUtxo.output.address,
        value: valueB,
        datum: { type: "inline", data: streamDatumToData(datumB) },
      }),
    ];

    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * True Dynamic Discounting (`MutualEarlySettle`): dual-signed atomic early
   * settlement between Treasury (`locker`) and Holder (`beneficiary`) on an
   * irrevocable stream, denominated strictly in the stream's own vesting asset.
   */
  async mutualEarlySettle(params: {
    streamUtxo: UTxO;
    /** Settlement amount in the stream's vesting asset (lovelace or token units). */
    settleAmount: bigint;
    /** Full bech32 address that receives the locker savings (lockedQty - settleAmount). */
    lockerAddress: string;
    sellerAddress?: string;
    feeCollectorAddress?: string;
    nowMs?: number;
    lockerNativeScript?: NativeScript | string;
    beneficiaryNativeScript?: NativeScript | string;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    const asset = datum.schedule.vesting[0];
    if (!asset) throw new Error("StreamDatum has no vesting asset");

    if (datum.revocable) {
      throw new Error(
        "Stream is revocable; use Revoke (Fair Clawback) or ConfirmStream first",
      );
    }
    if (
      datum.schedule.locker.kind === datum.schedule.beneficiary.kind &&
      datum.schedule.locker.hash === datum.schedule.beneficiary.hash
    ) {
      throw new Error("Locker and beneficiary must be distinct credentials");
    }
    const lockerAddress = params.lockerAddress?.trim();
    if (!lockerAddress) {
      throw new Error("lockerAddress is required to return savings to the locker");
    }
    // Validate format early.
    extractAddressCredentials(lockerAddress);

    const isAda = isAdaAsset(asset.policyId, asset.assetName);
    const lockedQty = amountOf(params.streamUtxo, asset.policyId, asset.assetName);
    if (isAda && params.settleAmount < MIN_BUYOUT_ASK_LOVELACE) {
      throw new Error(
        `settleAmount must be at least ${MIN_BUYOUT_ASK_LOVELACE.toString()} lovelace (5 ADA)`,
      );
    }
    if (!isAda && params.settleAmount <= 0n) {
      throw new Error("settleAmount must be > 0 for native-token streams");
    }
    if (params.settleAmount > lockedQty) {
      throw new Error(
        `settleAmount (${params.settleAmount}) exceeds locked stream quantity (${lockedQty})`,
      );
    }

    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const until = Math.min(from + 180_000, datum.schedule.endTime);
    if (until < from) {
      throw new Error("Cannot mutually early-settle a stream after endTime");
    }

    const sellerAddress = this.resolveSellerAddress(datum, params.sellerAddress);
    const feeCollector = await this.resolveFeeCollectorAddress(params.feeCollectorAddress);
    const { fee, sellerNet } = computeFeeSplit(
      params.settleAmount,
      isAda,
      settingsRef.params.buyoutFeeBps,
    );

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const makePayoutValue = (qty: bigint) =>
      isAda
        ? [{ unit: "lovelace", quantity: qty.toString() }]
        : [
            { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
            { unit: unitOf(asset.policyId, asset.assetName), quantity: qty.toString() },
          ];

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      await this.spendStreamPart(
        params.streamUtxo,
        streamRedeemer.mutualEarlySettle(params.settleAmount),
      ),
      authorizeCredentialPart(datum.schedule.locker, params.lockerNativeScript),
      authorizeCredentialPart(datum.schedule.beneficiary, params.beneficiaryNativeScript),
      validity({ from, until }),
    ];

    if (sellerAddress === feeCollector.address) {
      parts.push(
        output({
          address: sellerAddress,
          value: makePayoutValue(sellerNet + fee),
          datum: { type: "inline", data: ownRefData },
        }),
      );
    } else {
      parts.push(
        output({
          address: sellerAddress,
          value: makePayoutValue(sellerNet),
          datum: { type: "inline", data: ownRefData },
        }),
      );
      if (fee > 0n) {
        parts.push(
          output({
            address: feeCollector.address,
            value: makePayoutValue(fee),
            datum: { type: "inline", data: ownRefData },
          }),
        );
      }
    }

    const savings = lockedQty - params.settleAmount;
    if (savings > 0n) {
      if (isAda) {
        const savingsLovelace = savings < MIN_FEE_UTXO_LOVELACE ? MIN_FEE_UTXO_LOVELACE : savings;
        parts.push(
          output({
            address: lockerAddress,
            value: [{ unit: "lovelace", quantity: savingsLovelace.toString() }],
            datum: { type: "inline", data: ownRefData },
          }),
        );
      } else {
        parts.push(
          output({
            address: lockerAddress,
            value: [
              { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
              { unit: unitOf(asset.policyId, asset.assetName), quantity: savings.toString() },
            ],
            datum: { type: "inline", data: ownRefData },
          }),
        );
      }
    }

    return this.builder.build(parts, { payer: this.wallet });
  }
}
