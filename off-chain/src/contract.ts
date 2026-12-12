import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mOutputReference,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  resolveScriptHash,
  serializePlutusScript,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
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

  async createStream(params: {
    beneficiaryAddress: string;
    amountLovelace: bigint;
    startTimeMs: number;
    endTimeMs: number;
    recoveryTimeMs?: number;
    revocable: boolean;
    preserveCallerStake?: boolean;
  }): Promise<BuiltTx> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const callerInfo = deserializeAddress(changeAddress);
    const locker = keyCredentialFromAddress(changeAddress);
    const beneficiary = keyCredentialFromAddress(params.beneficiaryAddress);

    const preserveStake = params.preserveCallerStake ?? true;
    const stakeHash = preserveStake
      ? callerInfo.stakeCredentialHash || undefined
      : undefined;
    const streamAddr = this.getStreamAddress(stakeHash);

    const datum: StreamDatum = {
      schedule: {
        beneficiary,
        locker,
        vesting: [{ policyId: "", assetName: "", total: params.amountLovelace }],
        startTime: params.startTimeMs,
        endTime: params.endTimeMs,
        recoveryTime:
          params.recoveryTimeMs ?? params.endTimeMs + 365 * 24 * 60 * 60 * 1000,
      },
      revocable: params.revocable,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const parts: PartEntry[] = [
      output({
        address: streamAddr,
        value: [{ unit: "lovelace", quantity: params.amountLovelace.toString() }],
        datum: { type: "inline", data: streamDatumToData(datum) },
      }),
    ];
    return this.builder.build(parts, { payer: this.wallet });
  }

  async claimStream(params: {
    streamUtxo: UTxO;
    validFromMs?: number;
  }): Promise<BuiltTx> {
    const { datum, lovelace } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key for direct claim");
    }
    const rawNow = params.validFromMs ?? (await chainTime(this.provider));
    const alignedStart = slotStart(this.builder, rawNow);

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.claim() },
      }),
      guard.pubKey({ keyHash: datum.schedule.beneficiary.hash }),
      validity({ from: alignedStart, until: alignedStart + 180_000 }),
    ];

    if (alignedStart < datum.schedule.endTime) {
      const asset = datum.schedule.vesting[0];
      const vested = vestedQuantity(
        asset.total,
        datum.schedule.startTime,
        datum.schedule.endTime,
        alignedStart,
      );
      const remaining = asset.total - vested;
      const contLovelace = remaining < lovelace ? remaining : lovelace;
      parts.push(
        output({
          address: params.streamUtxo.output.address,
          value: [{ unit: "lovelace", quantity: contLovelace.toString() }],
          datum: { type: "inline", data: streamDatumToData(datum) },
        }),
      );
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
      const { datum, lovelace } = this.decodeStreamUtxo(streamUtxo);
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
        const asset = datum.schedule.vesting[0];
        const vested = vestedQuantity(
          asset.total,
          datum.schedule.startTime,
          datum.schedule.endTime,
          alignedStart,
        );
        const remaining = asset.total - vested;
        const contLovelace = remaining < lovelace ? remaining : lovelace;
        parts.push(
          output({
            address: streamUtxo.output.address,
            value: [{ unit: "lovelace", quantity: contLovelace.toString() }],
            datum: { type: "inline", data: streamDatumToData(datum) },
          }),
        );
      }
    }

    return this.builder.build(parts, { payer: this.wallet });
  }

  async revokeStream(params: {
    streamUtxo: UTxO;
    beneficiaryAddress: string;
    nowMs?: number;
  }): Promise<BuiltTx> {
    const { datum, lovelace } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.locker.kind !== "key") {
      throw new Error("Locker must be a verification key for direct revoke");
    }
    const settingsRef = await this.fetchSettingsRef();
    const now = params.nowMs ?? (await chainTime(this.provider));
    const validFrom = slotStart(this.builder, now);
    const validUntil = validFrom + 120_000;

    const asset = datum.schedule.vesting[0];
    const vestedAtUb = vestedQuantity(
      asset.total,
      datum.schedule.startTime,
      datum.schedule.endTime,
      validUntil,
    );
    const unvested = asset.total - vestedAtUb;
    const owed = lovelace > unvested ? lovelace - unvested : 0n;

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

    if (owed > 0n) {
      const payout = owed < MIN_FEE_UTXO_LOVELACE ? MIN_FEE_UTXO_LOVELACE : owed;
      parts.push(
        output({
          address: params.beneficiaryAddress,
          value: [{ unit: "lovelace", quantity: payout.toString() }],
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
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    const settingsRef = await this.fetchSettingsRef();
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
    if (!datum.revocable && from >= datum.schedule.startTime) {
      throw new Error("Top-up only allowed while revocable or before start_time");
    }
    const adaIdx = datum.schedule.vesting.findIndex(
      (a) => a.policyId === "" && a.assetName === "",
    );
    if (adaIdx < 0) throw new Error("Stream has no ADA asset to top up");
    const vesting = datum.schedule.vesting.map((a, i) =>
      i === adaIdx ? { ...a, total: a.total + params.addedLovelace } : a,
    );
    const nextDatum: StreamDatum = {
      ...datum,
      schedule: { ...datum.schedule, vesting },
    };
    const amount = params.streamUtxo.output.amount.map((a) =>
      a.unit === "lovelace"
        ? { ...a, quantity: (BigInt(a.quantity) + params.addedLovelace).toString() }
        : a,
    );
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.topUp(params.addedLovelace) },
      }),
      guard.pubKey({ keyHash: datum.schedule.locker.hash }),
      validity({ from, until: from + 120_000 }),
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
    sellerAddress: string;
    feeCollectorAddress: string;
    newBeneficiaryCredential?: Credential;
  }): Promise<BuiltTx> {
    const { datum } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.buyoutAsk === null) {
      throw new Error("Stream is not listed for buyout");
    }
    const settingsRef = await this.fetchSettingsRef();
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

    const parts: PartEntry[] = [
      referenceInput({ utxo: settingsRef.utxo }),
      spend.plutus({
        utxo: params.streamUtxo,
        script: { code: this.streamScript, version: "V3" },
        redeemer: { data: streamRedeemer.buyoutStream(newBeneficiary) },
      }),
      output({
        address: params.sellerAddress,
        value: [{ unit: "lovelace", quantity: sellerNet.toString() }],
        datum: { type: "inline", data: ownRefData },
      }),
      output({
        address: params.streamUtxo.output.address,
        value: params.streamUtxo.output.amount,
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
    ];

    if (datum.buyoutDeadline !== null) {
      const now = await chainTime(this.provider);
      const from = slotStart(this.builder, now);
      const until = Math.min(from + 120_000, datum.buyoutDeadline);
      if (until <= from) {
        throw new Error("Buyout offer has expired");
      }
      parts.push(validity({ from, until }));
    }

    if (fee > 0n) {
      parts.push(
        output({
          address: params.feeCollectorAddress,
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
    sellerAddress: string;
    feeCollectorAddress: string;
    buyerKeyHash: string;
    buyoutFeeBps?: number;
  }): Promise<BuiltTx> {
    const { datum, lovelace } = this.decodeStreamUtxo(params.streamUtxo);
    if (datum.revocable) {
      throw new Error("Only irrevocable streams can be sold");
    }
    if (datum.schedule.beneficiary.kind !== "key") {
      throw new Error("Beneficiary must be a verification key");
    }
    const settingsRef = await this.fetchSettingsRef();
    const { fee, sellerNet } = computeBuyoutSplit(
      params.priceLovelace,
      params.buyoutFeeBps ?? 30,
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
      output({
        address: params.streamUtxo.output.address,
        value: [{ unit: "lovelace", quantity: lovelace.toString() }],
        datum: { type: "inline", data: streamDatumToData(nextDatum) },
      }),
      output({
        address: params.sellerAddress,
        value: [{ unit: "lovelace", quantity: sellerNet.toString() }],
        datum: { type: "inline", data: ownRefData },
      }),
    ];

    if (fee > 0n) {
      parts.push(
        output({
          address: params.feeCollectorAddress,
          value: [{ unit: "lovelace", quantity: fee.toString() }],
          datum: { type: "inline", data: ownRefData },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  }
}
