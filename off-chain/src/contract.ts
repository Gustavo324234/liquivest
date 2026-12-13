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
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  slotStart,
  sortVestingBundle,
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

export type GiftCardProvider = IFetcher & ISubmitter & IEvaluator;

export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type StreamDatum = {
  schedule: VestingDatum;
  revocable: boolean;
  buyoutAsk: bigint | null;
  /** POSIX ms; BuyoutStream must complete before it. */
  buyoutDeadline: number | null;
};

export type VestedAssetInput = {
  policyId: string;
  assetName: string;
  quantity: bigint;
};

export type CreateStreamParams = {
  beneficiaryAddress: string;
  /** ADA amount (legacy/simple). Ignored when `assets` is provided. */
  amountLovelace?: bigint;
  /** Multi-asset vesting schedule. If omitted, uses `amountLovelace` as ADA. */
  assets?: VestedAssetInput[];
  startTimeMs: number;
  endTimeMs: number;
  recoveryTimeMs?: number;
  revocable: boolean;
  preserveCallerStake?: boolean;
};

function isAdaAsset(policyId: string, assetName: string): boolean {
  return (policyId === "" || policyId === "lovelace") && (assetName === "" || assetName === "lovelace");
}

function unitOf(policyId: string, assetName: string): string {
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

export function computeBuyoutSplit(
  priceLovelace: bigint,
  buyoutFeeBps: number,
): { fee: bigint; sellerNet: bigint } {
  if (buyoutFeeBps === 0) {
    return { fee: 0n, sellerNet: priceLovelace };
  }
  const rawFee = (priceLovelace * BigInt(buyoutFeeBps)) / 10_000n;
  const fee = rawFee < MIN_FEE_UTXO_LOVELACE ? MIN_FEE_UTXO_LOVELACE : rawFee;
  return { fee, sellerNet: priceLovelace - fee };
}

export function streamDatumToData(d: StreamDatum): Data {
  return mConStr0([
    vestingDatumToData(d.schedule),
    d.revocable ? mConStr1([]) : mConStr0([]),
    d.buyoutAsk !== null ? mConStr0([d.buyoutAsk]) : mConStr1([]),
    d.buyoutDeadline !== null ? mConStr0([d.buyoutDeadline]) : mConStr1([]),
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

export function decodeStreamDatum(datumCbor: string): StreamDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constrIndex(json) !== 0 || (json.fields?.length ?? 0) < 4) {
    throw new Error("Invalid StreamDatum");
  }
  const [schedJson, revocableJson, buyoutJson, deadlineJson] = json.fields!;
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
  const buyoutIdx = constrIndex(buyoutJson);
  const buyoutAsk =
    buyoutIdx === 0 && buyoutJson?.fields?.[0]?.int !== undefined
      ? BigInt(buyoutJson.fields[0].int)
      : null;

  return {
    schedule: {
      beneficiary: decodeCredential(benJson),
      locker: decodeCredential(lockerJson),
      vesting: vestingList,
      startTime: Number(startJson?.int ?? 0),
      endTime: Number(endJson?.int ?? 0),
      recoveryTime: Number(recJson?.int ?? 0),
    },
    revocable: revFlag === 1,
    buyoutAsk,
    buyoutDeadline:
      constrIndex(deadlineJson) === 0 && deadlineJson?.fields?.[0]?.int !== undefined
        ? Number(deadlineJson.fields[0].int)
        : null,
  };
}

export const streamRedeemer = {
  claim: (): Data => mConStr0([]),
  cancel: (): Data => mConStr1([]),
  revoke: (): Data => mConStr2([]),
  confirmStream: (): Data => mConStr3([]),
  listForBuyout: (askLovelace: bigint, deadline: number | null = null): Data =>
    mConStr(4, [
      askLovelace,
      deadline !== null ? mConStr0([deadline]) : mConStr1([]),
    ]),
  cancelBuyout: (): Data => mConStr(5, []),
  buyoutStream: (newBeneficiary: Credential): Data =>
    mConStr(6, [credentialToData(newBeneficiary)]),
  transferBeneficiary: (newBeneficiary: Credential): Data =>
    mConStr(7, [credentialToData(newBeneficiary)]),
  topUp: (addedLovelace: bigint): Data => mConStr(8, [addedLovelace]),
  acceptOffer: (priceLovelace: bigint, buyer: Credential): Data =>
    mConStr(9, [priceLovelace, credentialToData(buyer)]),
  splitStream: (splitBps: number): Data => mConStr(10, [splitBps]),
  mutualEarlySettle: (settleLovelace: bigint): Data => mConStr(11, [settleLovelace]),
};

function keyCredentialFromAddress(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Address has no payment credential: ${address}`);
}

export function lovelaceOfUtxo(utxo: UTxO): bigint {
  const ada = utxo.output.amount.find((a) => a.unit === "lovelace");
  return ada ? BigInt(ada.quantity) : 0n;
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

  constructor(config: LiquiVestContractConfig) {
    this.provider = config.provider;
    this.network = config.network;
    this.networkId = networkConfig(config.network).networkId === 1 ? 1 : 0;
    this.wallet = config.wallet;
    this.settings = config.settings;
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

  private addressForCredential(cred: Credential): string {
    if (cred.kind !== "key") {
      throw new Error("Only key credentials can be derived to an address automatically; provide the address explicitly");
    }
    return serializeAddressObj(pubKeyAddress(cred.hash), this.networkId);
  }

  private addressMatchesCredential(address: string, expected: Credential, label: string): void {
    let actual: Credential;
    try {
      actual = keyCredentialFromAddress(address);
    } catch {
      throw new Error(`${label} is invalid or missing a payment credential`);
    }
    if (actual.kind !== expected.kind || actual.hash !== expected.hash) {
      throw new Error(`${label} does not match the expected ${expected.kind} credential`);
    }
  }

  async resolveFeeCollectorAddress(provided?: string): Promise<{ address: string; hash: string }> {
    const settingsRef = await this.fetchSettingsRef();
    const expected: Credential = { kind: "key", hash: settingsRef.params.feeCollector };
    const address = provided?.trim() || this.addressForCredential(expected);
    this.addressMatchesCredential(address, expected, "feeCollectorAddress");
    return { address, hash: expected.hash };
  }

  resolveSellerAddress(datum: StreamDatum, provided?: string): string {
    const expected = datum.schedule.beneficiary;
    const address = provided?.trim() || this.addressForCredential(expected);
    this.addressMatchesCredential(address, expected, "sellerAddress");
    return address;
  }

  async fetchStreams(stakeCredentialHash?: string): Promise<DecodedStream[]> {
    const addr = this.getStreamAddress(stakeCredentialHash);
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

  private resolveKoiosCredentialUrl(): string | null {
    const providerBase = (
      this.provider as unknown as {
        _axiosInstance?: { defaults?: { baseURL?: string } };
      }
    )?._axiosInstance?.defaults?.baseURL;
    if (providerBase && providerBase.toLowerCase().includes("koios")) {
      return `${providerBase.replace(/\/+$/, "")}/credential_utxos`;
    }
    const net =
      typeof this.network === "string" ? this.network.toLowerCase() : "";
    if (net !== "preprod" && net !== "preview" && net !== "mainnet") {
      return null;
    }
    const win = (
      globalThis as unknown as {
        window?: { location?: { hostname?: string } };
      }
    ).window;
    if (win?.location?.hostname) {
      const host = win.location.hostname;
      if (host === "localhost" || host === "127.0.0.1" || host === "liquivest.orioncrea.com") {
        return `/koios-${net}/api/v1/credential_utxos`;
      }
    }
    const koiosSub = net === "mainnet" ? "api" : net;
    return `https://${koiosSub}.koios.rest/api/v1/credential_utxos`;
  }

  /**
   * Discovers all live stream UTxOs across the entire network for this validator
   * (regardless of StakeCredential) via Koios `/credential_utxos`, merged and
   * deduplicated with local `fetchStreams()` + `extraStakeHashes` for devnet fallback.
   */
  async fetchGlobalStreams(extraStakeHashes: string[] = []): Promise<DecodedStream[]> {
    const byOutRef = new Map<string, DecodedStream>();
    const addDecoded = (stream: DecodedStream) => {
      const key = `${stream.utxo.input.txHash}#${stream.utxo.input.outputIndex}`;
      if (!byOutRef.has(key)) byOutRef.set(key, stream);
    };

    const koiosUrl = this.resolveKoiosCredentialUrl();
    if (koiosUrl && typeof fetch === "function") {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(koiosUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            _payment_credentials: [this.streamScriptHash],
            _extended: true,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) {
          const rows = (await res.json()) as Array<{
            tx_hash: string;
            tx_index: number;
            address: string;
            value: string;
            asset_list?: Array<{
              policy_id: string;
              asset_name?: string;
              quantity: string;
            }>;
            inline_datum?: { bytes?: string } | null;
          }>;
          for (const row of rows) {
            if (!row.inline_datum?.bytes) continue;
            const amount = [
              { unit: "lovelace", quantity: String(row.value) },
              ...(row.asset_list ?? []).map((a) => ({
                unit: `${a.policy_id}${a.asset_name ?? ""}`,
                quantity: String(a.quantity),
              })),
            ];
            const utxo: UTxO = {
              input: { txHash: row.tx_hash, outputIndex: Number(row.tx_index) },
              output: {
                address: row.address,
                amount,
                plutusData: row.inline_datum.bytes,
              },
            };
            try {
              addDecoded(this.decodeStreamUtxo(utxo));
            } catch {
              // Ignore non-stream UTxOs
            }
          }
        }
      } catch {
        // Fallback to provider address queries below
      }
    }

    const stakeQueries = [undefined, ...extraStakeHashes];
    const settled = await Promise.allSettled(
      stakeQueries.map((stake) => this.fetchStreams(stake)),
    );
    for (const item of settled) {
      if (item.status === "fulfilled") {
        for (const s of item.value) addDecoded(s);
      }
    }
    return Array.from(byOutRef.values());
  }

  private async fetchSettingsRef(): Promise<{
    utxo: UTxO;
    params: LiquiVestParams;
  }> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (!utxo || !utxo.output.plutusData) {
      throw new Error("Settings UTxO not found on chain");
    }
    const { state } = decodeSettings(utxo.output.plutusData);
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
    const recoveryTimeMs = params.recoveryTimeMs ?? params.endTimeMs + 365 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(recoveryTimeMs) || !Number.isInteger(recoveryTimeMs)) {
      throw new Error("recoveryTimeMs must be an integer millisecond timestamp");
    }
    if (recoveryTimeMs <= params.endTimeMs) {
      throw new Error("recoveryTimeMs must be after endTimeMs");
    }

    const rawAssets: VestedAssetInput[] = params.assets?.length
      ? params.assets
      : [{ policyId: "", assetName: "", quantity: params.amountLovelace ?? 0n }];
    if (rawAssets.length === 0) throw new Error("At least one vesting asset is required");
    const normalized = rawAssets.map((a) => ({
      policyId: a.policyId === "lovelace" ? "" : a.policyId,
      assetName: a.assetName === "lovelace" ? "" : a.assetName,
      quantity: a.quantity,
    }));
    const seen = new Set<string>();
    for (const a of normalized) {
      if (a.quantity <= 0n) throw new Error("Each vesting asset quantity must be > 0");
      const key = `${a.policyId}.${a.assetName}`;
      if (seen.has(key)) throw new Error(`Duplicate vesting asset: ${key || "lovelace"}`);
      seen.add(key);
    }
    const ada = normalized.find((a) => isAdaAsset(a.policyId, a.assetName));
    if (!ada || ada.quantity < MIN_FEE_UTXO_LOVELACE) {
      throw new Error(`ADA vesting amount must be at least ${MIN_FEE_UTXO_LOVELACE.toString()} lovelace (min UTxO)`);
    }

    let beneficiary: Credential;
    try {
      beneficiary = keyCredentialFromAddress(params.beneficiaryAddress);
    } catch {
      throw new Error("beneficiaryAddress is invalid or missing a payment credential");
    }
    if (beneficiary.kind !== "key") {
      throw new Error("beneficiaryAddress must resolve to a verification-key credential");
    }

    return { recoveryTimeMs, normalized, beneficiary };
  }

  private buildStreamOutputPart(
    params: CreateStreamParams,
    locker: Credential,
    callerStakeHash: string | undefined,
  ): PartEntry {
    const { recoveryTimeMs, normalized, beneficiary } =
      this.validateAndNormalizeStreamParams(params);

    const preserveStake = params.preserveCallerStake ?? true;
    const stakeHash = preserveStake ? callerStakeHash : undefined;
    const streamAddr = this.getStreamAddress(stakeHash);

    const sortedVesting = sortVestingBundle(
      normalized.map((a) => ({
        policyId: a.policyId,
        assetName: a.assetName,
        total: a.quantity,
      })),
    );

    const datum: StreamDatum = {
      schedule: {
        beneficiary,
        locker,
        vesting: sortedVesting,
        startTime: params.startTimeMs,
        endTime: params.endTimeMs,
        recoveryTime: recoveryTimeMs,
      },
      revocable: params.revocable,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const value = sortedVesting.map((a) => ({
      unit: unitOf(a.policyId, a.assetName),
      quantity: a.total.toString(),
    }));

    return output({
      address: streamAddr,
      value,
      datum: { type: "inline", data: streamDatumToData(datum) },
    });
  }

  async createStream(params: CreateStreamParams): Promise<BuiltTx> {
    this.validateAndNormalizeStreamParams(params);
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const callerInfo = deserializeAddress(changeAddress);
    const locker = keyCredentialFromAddress(changeAddress);
    const stakeHash = callerInfo.stakeCredentialHash || undefined;
    const part = this.buildStreamOutputPart(params, locker, stakeHash);
    return this.builder.build([part], { payer: this.wallet });
  }

  /**
   * Creates multiple independent stream UTxOs atomically in a single Cardano
   * transaction (eUTxO batch payroll).
   */
  async createBatchStreams(items: CreateStreamParams[]): Promise<BuiltTx> {
    if (items.length === 0) {
      throw new Error("At least one stream item is required for batch payroll");
    }
    for (const item of items) {
      this.validateAndNormalizeStreamParams(item);
    }
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const callerInfo = deserializeAddress(changeAddress);
    const locker = keyCredentialFromAddress(changeAddress);
    const stakeHash = callerInfo.stakeCredentialHash || undefined;
    const parts = items.map((item) =>
      this.buildStreamOutputPart(item, locker, stakeHash),
    );
    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * Mints demo native tokens (default: 10,000 tUSDM) directly to the connected
   * wallet using a one-signature native policy so judges/users can test
   * multi-asset stablecoin payroll and factoring on Preprod.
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
    /** Defaults to chain time. */
    validFromMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key for direct claim");
    }

    const rawNow = params.validFromMs ?? (await chainTime(this.provider));
    const alignedStart = slotStart(this.builder, rawNow);
    const validUntil = alignedStart + 180_000;

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.claim() },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      validity({ from: alignedStart, until: validUntil }),
    ];

    if (alignedStart < datum.schedule.endTime) {
      // Preserve >= (total - vested) for every vesting asset. Extra ADA is allowed; non-vesting tokens are not.
      let value: { unit: string; quantity: string }[] = [];
      let keptAda = 0n;
      for (const asset of datum.schedule.vesting) {
        const vested = vestedQuantity(
          asset.total,
          datum.schedule.startTime,
          datum.schedule.endTime,
          alignedStart,
        );
        const remaining = asset.total - vested;
        const inUtxo = amountOf(params.streamUtxo, asset.policyId, asset.assetName);
        const keep = remaining < inUtxo ? remaining : inUtxo;
        if (keep > 0n) {
          value = upsertAmount(value, unitOf(asset.policyId, asset.assetName), keep);
          if (isAdaAsset(asset.policyId, asset.assetName)) keptAda = keep;
        }
      }
      // Keep min ADA when there is value but ADA ended up below min (ledger safety). Validator allows extra ADA.
      const currentAda = BigInt(value.find((a) => a.unit === "lovelace")?.quantity ?? "0");
      if (value.length > 0 && currentAda < MIN_FEE_UTXO_LOVELACE) {
        // Only bump if UTxO has enough ADA available to satisfy it; otherwise keep what we can.
        const inAda = amountOf(params.streamUtxo, "", "");
        const bump = inAda < MIN_FEE_UTXO_LOVELACE ? inAda : MIN_FEE_UTXO_LOVELACE;
        if (bump > currentAda) value = upsertAmount(value, "lovelace", bump);
      }
      // If no vesting assets remain (should not happen before end), keep nothing.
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
  }): Promise<BuiltTx> {
    if (params.streamUtxos.length === 0) {
      throw new Error("At least one stream UTxO is required for batch claim");
    }
    const rawNow = params.validFromMs ?? (await chainTime(this.provider));
    const alignedStart = slotStart(this.builder, rawNow);

    const parts: PartEntry[] = [
      validity({ from: alignedStart, until: alignedStart + 180_000 }),
    ];
    const seenSigners = new Set<string>();

    for (const streamUtxo of params.streamUtxos) {
      const { datum } = this.decodeStreamUtxo(streamUtxo);
      if (datum.schedule.beneficiary.kind !== "key") {
        throw new Error("Beneficiary must be a verification key for direct claim");
      }
      if (!seenSigners.has(datum.schedule.beneficiary.hash)) {
        seenSigners.add(datum.schedule.beneficiary.hash);
        parts.push(guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }));
      }
      parts.push(
        spend.plutus({
          utxo: streamUtxo,
          script: { code: this.streamScript, version: "V3" },
          redeemer: { data: streamRedeemer.claim() },
        }),
      );
      if (alignedStart < datum.schedule.endTime) {
        let value: { unit: string; quantity: string }[] = [];
        for (const asset of datum.schedule.vesting) {
          const vested = vestedQuantity(
            asset.total,
            datum.schedule.startTime,
            datum.schedule.endTime,
            alignedStart,
          );
          const remaining = asset.total - vested;
          const inUtxo = amountOf(streamUtxo, asset.policyId, asset.assetName);
          const keep = remaining < inUtxo ? remaining : inUtxo;
          if (keep > 0n) {
            value = upsertAmount(value, unitOf(asset.policyId, asset.assetName), keep);
          }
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
    /** Required when vested-but-unclaimed funds are still owed to beneficiary. */
    beneficiaryAddress?: string;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum, lovelace } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.locker.kind !== "key") {
      throw new Error("Locker must be a verification key for direct cancel");
    }
    const now = params.nowMs ?? (await chainTime(this.provider));
    if (now <= datum.schedule.recoveryTime) {
      throw new Error("Stream cannot be cancelled before recoveryTime");
    }
    const validFrom = Math.max(
      slotStart(this.builder, now),
      datum.schedule.recoveryTime + 1_000,
    );
    const validUntil = validFrom + 120_000;

    const owedByAsset = datum.schedule.vesting.map((asset) => {
      const vestedAtUb = vestedQuantity(
        asset.total,
        datum.schedule.startTime,
        datum.schedule.endTime,
        validUntil,
      );
      const unvested = asset.total - vestedAtUb;
      const inUtxo =
        asset.policyId === "" && asset.assetName === ""
          ? lovelace
          : BigInt(
              params.streamUtxo.output.amount.find(
                (a) => a.unit === `${asset.policyId}${asset.assetName}`,
              )?.quantity ?? "0",
            );
      const rawOwed = inUtxo > unvested ? inUtxo - unvested : 0n;
      const owed = rawOwed > vestedAtUb ? vestedAtUb : rawOwed;
      return { ...asset, owed };
    });
    const owedAssets = owedByAsset.filter((a) => a.owed > 0n);

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.cancel() },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
      validity({ from: validFrom, until: validUntil }),
    ];

    if (owedAssets.length > 0) {
      const beneficiaryAddress = this.resolveSellerAddress(datum, params.beneficiaryAddress);
      const ownRefData = mOutputReference(
        params.streamUtxo.input.txHash,
        params.streamUtxo.input.outputIndex,
      );
      const payoutValue = owedAssets.map((a) => ({
        unit: unitOf(a.policyId, a.assetName),
        quantity: (isAdaAsset(a.policyId, a.assetName) && a.owed < MIN_FEE_UTXO_LOVELACE
          ? MIN_FEE_UTXO_LOVELACE
          : a.owed
        ).toString(),
      }));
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
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.locker.kind !== "key") {
      throw new Error("Locker must be a verification key for direct revoke");
    }
    const beneficiaryAddress = this.resolveSellerAddress(datum, params.beneficiaryAddress);

    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const validFrom = slotStart(this.builder, now);
    const validUntil = validFrom + 120_000;

    const owedByAsset = datum.schedule.vesting.map((asset) => {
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
      return { ...asset, owed };
    });
    const owedAssets = owedByAsset.filter((a) => a.owed > 0n);

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.revoke() },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
      validity({ from: validFrom, until: validUntil }),
    ];

    if (owedAssets.length > 0) {
      let payoutValue = owedAssets.map((a) => ({
        unit: unitOf(a.policyId, a.assetName),
        quantity: (isAdaAsset(a.policyId, a.assetName) && a.owed < MIN_FEE_UTXO_LOVELACE
          ? MIN_FEE_UTXO_LOVELACE
          : a.owed
        ).toString(),
      }));
      if (!payoutValue.some((a) => a.unit === "lovelace")) {
        payoutValue = upsertAmount(payoutValue, "lovelace", MIN_FEE_UTXO_LOVELACE);
      }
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

  async confirmStream(params: { streamUtxo: UTxO }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.locker.kind !== "key") {
      throw new Error("Locker must be a verification key for direct confirm");
    }
    const nextDatum: StreamDatum = {
      ...datum,
      revocable: false,
      buyoutAsk: null,
      buyoutDeadline: null,
    };
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.confirmStream() },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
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
    askLovelace: bigint;
    /** Optional POSIX ms offer expiry. */
    deadline?: number;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const until = from + 180_000;
    const nextDatum: StreamDatum = {
      ...datum,
      buyoutAsk: params.askLovelace,
      buyoutDeadline: params.deadline ?? null,
    };
    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.listForBuyout(params.askLovelace, params.deadline ?? null) },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      validity({ from, until }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async cancelBuyout(params: { streamUtxo: UTxO }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    const nextDatum: StreamDatum = {
      ...datum,
      buyoutAsk: null,
      buyoutDeadline: null,
    };
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.cancelBuyout() },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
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
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    if (datum.revocable) {
      throw new Error("Confirm the stream irrevocable before transferring beneficiary");
    }
    if (datum.buyoutAsk !== null) {
      throw new Error("Cancel the buyout listing before transferring");
    }
    const nextDatum: StreamDatum = {
      ...datum,
      schedule: { ...datum.schedule, beneficiary: params.newBeneficiary },
    };
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.transferBeneficiary(params.newBeneficiary) },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async topUp(params: {
    streamUtxo: UTxO;
    addedLovelace: bigint;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.locker.kind !== "key") {
      throw new Error("Locker must be a verification key for top-up");
    }
    if (params.addedLovelace <= 0n) throw new Error("Top-up must be positive");
    if (datum.buyoutAsk !== null) throw new Error("Stream is listed for buyout");
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    if (from >= datum.schedule.startTime) {
      throw new Error("Top-up only allowed before start_time so vested amounts never change retroactively");
    }
    const adaIdx = datum.schedule.vesting.findIndex((a) => isAdaAsset(a.policyId, a.assetName));
    if (adaIdx < 0) throw new Error("Stream has no ADA asset to top up");
    const vesting = datum.schedule.vesting.map((a, i) =>
      i === adaIdx ? { ...a, total: a.total + params.addedLovelace } : a,
    );
    const nextDatum: StreamDatum = {
      ...datum,
      schedule: { ...datum.schedule, vesting },
    };
    const amount = upsertAmount(
      params.streamUtxo.output.amount,
      "lovelace",
      amountOf(params.streamUtxo, "", "") + params.addedLovelace,
    );
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.topUp(params.addedLovelace) },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
      validity({ from, until: Math.min(from + 120_000, datum.schedule.startTime - 1) }),
      output({
        address: params.streamUtxo.output.address,
        value: amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async buyoutStream(params: {
    streamUtxo: UTxO;
    /** Defaults to the listed beneficiary (seller) address derived from datum. */
    sellerAddress?: string;
    /** Defaults to the protocol fee collector from settings. */
    feeCollectorAddress?: string;
    newBeneficiaryCredential?: Credential;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.buyoutAsk === null) {
      throw new Error("Stream is not listed for buyout");
    }
    const settingsRef = await this.fetchSettingsRef();
    const sellerAddress = this.resolveSellerAddress(datum, params.sellerAddress);
    const feeCollector = await this.resolveFeeCollectorAddress(params.feeCollectorAddress);
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const newBeneficiary =
      params.newBeneficiaryCredential ?? keyCredentialFromAddress(changeAddress);

    const { fee, sellerNet } = computeBuyoutSplit(
      datum.buyoutAsk,
      settingsRef.params.buyoutFeeBps,
    );

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const nextDatum: StreamDatum = {
      schedule: { ...datum.schedule, beneficiary: newBeneficiary },
      revocable: false,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const until =
      datum.buyoutDeadline !== null
        ? Math.min(from + 120_000, datum.buyoutDeadline)
        : from + 180_000;
    if (until <= from) {
      throw new Error("Buyout offer has expired");
    }

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.buyoutStream(newBeneficiary) },
      }),
      validity({ from, until }),
      output({
        address: sellerAddress,
        value: [{ unit: "lovelace", quantity: sellerNet.toString() }],
        datum: { type: "inline", data: ownRefData },
      }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];

    if (fee > 0n) {
      parts.push(
        output({
          address: feeCollector.address,
          value: [{ unit: "lovelace", quantity: fee.toString() }],
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async acceptOffer(params: {
    streamUtxo: UTxO;
    priceLovelace: bigint;
    /** Defaults to the listed beneficiary (seller) address derived from datum. */
    sellerAddress?: string;
    /** Defaults to the protocol fee collector from settings. */
    feeCollectorAddress?: string;
    buyerKeyHash: string;
    /** Defaults to on-chain settings buyoutFeeBps. */
    buyoutFeeBps?: number;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.revocable) {
      throw new Error("Only irrevocable streams can be sold");
    }
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    const settingsRef = await this.fetchSettingsRef();
    if (
      params.buyoutFeeBps !== undefined &&
      params.buyoutFeeBps !== settingsRef.params.buyoutFeeBps
    ) {
      throw new Error(
        `buyoutFeeBps must match on-chain settings (${settingsRef.params.buyoutFeeBps})`,
      );
    }
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const until = from + 180_000;
    const sellerAddress = this.resolveSellerAddress(datum, params.sellerAddress);
    const feeCollector = await this.resolveFeeCollectorAddress(params.feeCollectorAddress);
    const { fee, sellerNet } = computeBuyoutSplit(
      params.priceLovelace,
      settingsRef.params.buyoutFeeBps,
    );

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );
    const buyerCred: Credential = { kind: "key", hash: params.buyerKeyHash };

    const nextDatum: StreamDatum = {
      schedule: { ...datum.schedule, beneficiary: buyerCred },
      revocable: false,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.acceptOffer(params.priceLovelace, buyerCred) },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      guard.pubKey({ keyHash: params.buyerKeyHash }),
      validity({ from, until }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
      output({
        address: sellerAddress,
        value: [{ unit: "lovelace", quantity: sellerNet.toString() }],
        datum: { type: "inline", data: ownRefData },
      }),
    ];

    if (fee > 0n) {
      parts.push(
        output({
          address: feeCollector.address,
          value: [{ unit: "lovelace", quantity: fee.toString() }],
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * Splits an active, unlisted stream into two independent parallel eUTxO child streams.
   * splitBps must be an integer between 1000 (10%) and 9000 (90%).
   * On revocable streams, either locker (Treasury milestone tranching) or beneficiary may split;
   * on irrevocable streams, only beneficiary may split.
   */
  async splitStream(params: {
    streamUtxo: UTxO;
    splitBps: number;
    signerRole?: "locker" | "beneficiary";
  }): Promise<BuiltTx> {
    if (!Number.isInteger(params.splitBps) || params.splitBps < 1000 || params.splitBps > 9000) {
      throw new Error("splitBps must be an integer between 1000 (10%) and 9000 (90%)");
    }
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.buyoutAsk !== null) {
      throw new Error("Cannot split a stream while it is listed for buyout");
    }

    let signerKeyHash: string;
    if (!datum.revocable) {
      if (params.signerRole === "locker") {
        throw new Error("Only the beneficiary can split an irrevocable stream");
      }
      if (datum.schedule.beneficiary.kind !== "key") {
        throw new Error("Beneficiary must be a verification key");
      }
      signerKeyHash = datum.schedule.beneficiary.hash;
    } else if (params.signerRole === "locker") {
      if (datum.schedule.locker.kind !== "key") {
        throw new Error("Locker must be a verification key");
      }
      signerKeyHash = datum.schedule.locker.hash;
    } else if (params.signerRole === "beneficiary") {
      if (datum.schedule.beneficiary.kind !== "key") {
        throw new Error("Beneficiary must be a verification key");
      }
      signerKeyHash = datum.schedule.beneficiary.hash;
    } else {
      const { changeAddress } = await this.builder.readPayer(this.wallet);
      const caller = keyCredentialFromAddress(changeAddress);
      if (
        caller.kind === "key" &&
        datum.schedule.locker.kind === "key" &&
        caller.hash === datum.schedule.locker.hash
      ) {
        signerKeyHash = datum.schedule.locker.hash;
      } else if (datum.schedule.beneficiary.kind === "key") {
        signerKeyHash = datum.schedule.beneficiary.hash;
      } else {
        throw new Error("Authorized signer must hold a verification key");
      }
    }

    const bps = BigInt(params.splitBps);
    const vestingA = datum.schedule.vesting.map((a) => ({
      ...a,
      total: (a.total * bps) / 10_000n,
    }));
    const vestingB = datum.schedule.vesting.map((a, idx) => ({
      ...a,
      total: a.total - vestingA[idx].total,
    }));
    if (vestingA.some((a) => a.total <= 0n) || vestingB.some((a) => a.total <= 0n)) {
      throw new Error("Split amounts must be positive for all vested assets");
    }

    const datumA: StreamDatum = {
      schedule: { ...datum.schedule, vesting: vestingA },
      revocable: datum.revocable,
      buyoutAsk: null,
      buyoutDeadline: null,
    };
    const datumB: StreamDatum = {
      schedule: { ...datum.schedule, vesting: vestingB },
      revocable: datum.revocable,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const valueA: Array<{ unit: string; quantity: string }> = [];
    const valueB: Array<{ unit: string; quantity: string }> = [];
    for (const asset of params.streamUtxo.output.amount) {
      const inQty = BigInt(asset.quantity);
      const minA = (inQty * bps) / 10_000n;
      const minB = inQty - minA;
      if (asset.unit === "lovelace") {
        const outA = minA + 1n > 2_000_000n ? minA + 1n : 2_000_000n;
        const outB = minB + 1n > 2_000_000n ? minB + 1n : 2_000_000n;
        valueA.push({ unit: "lovelace", quantity: outA.toString() });
        valueB.push({ unit: "lovelace", quantity: outB.toString() });
      } else {
        valueA.push({ unit: asset.unit, quantity: minA.toString() });
        valueB.push({ unit: asset.unit, quantity: minB.toString() });
      }
    }

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.splitStream(params.splitBps) },
      }),
      guard.pubKey({ keyHash: signerKeyHash }),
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
   * irrevocable stream. Consumes and closes the stream UTxO directly (zero double
   * capital), pays beneficiary `settleLovelace - fee`, pays protocol `fee`
   * (`30 bps` / `1.5 ADA` floor), and returns the discount savings immediately
   * to the payer/treasury wallet.
   */
  async mutualEarlySettle(params: {
    streamUtxo: UTxO;
    settleLovelace: bigint;
    sellerAddress?: string;
    feeCollectorAddress?: string;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.revocable) {
      throw new Error("Stream is revocable; use Revoke (Fair Clawback) or ConfirmStream first");
    }
    if (datum.schedule.locker.kind !== "key" || datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Both locker and beneficiary must be verification keys for direct mutual settlement");
    }
    if (datum.schedule.locker.hash === datum.schedule.beneficiary.hash) {
      throw new Error("Locker and beneficiary must be distinct credentials");
    }
    if (params.settleLovelace < MIN_BUYOUT_ASK_LOVELACE) {
      throw new Error(`settleLovelace must be at least ${MIN_BUYOUT_ASK_LOVELACE.toString()} lovelace (5 ADA)`);
    }

    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const from = slotStart(this.builder, now);
    const until = from + 180_000;

    const sellerAddress = this.resolveSellerAddress(datum, params.sellerAddress);
    const feeCollector = await this.resolveFeeCollectorAddress(params.feeCollectorAddress);
    const { fee, sellerNet } = computeBuyoutSplit(
      params.settleLovelace,
      settingsRef.params.buyoutFeeBps,
    );

    const ownRefData = mOutputReference(
      params.streamUtxo.input.txHash,
      params.streamUtxo.input.outputIndex,
    );

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.mutualEarlySettle(params.settleLovelace) },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      validity({ from, until }),
      output({
        address: sellerAddress,
        value: [{ unit: "lovelace", quantity: sellerNet.toString() }],
        datum: { type: "inline", data: ownRefData },
      }),
    ];

    if (fee > 0n) {
      parts.push(
        output({
          address: feeCollector.address,
          value: [{ unit: "lovelace", quantity: fee.toString() }],
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }
}
