import {
  type BuiltTx,
  deserializeAddress,
  guard,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  resolveScriptHash,
  spend,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  type Credential,
  invokeWithdrawalScript,
  launchParts,
  lovelaceSpendingLimitScript,
  settingsTypedScript,
  smartWalletScript,
  settingsScriptAddress,
  smartWalletScriptAddress,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

function stringToHex(value: string): string {
  return Buffer.from(value, "utf8").toString("hex");
}

import {
  type GiftCardProvider,
  LiquiVestContract,
  type StreamDatum,
  streamDatumToData,
} from "./contract.js";

export type SmartWalletTreasuryConfig = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** Seed UTxO for the one-shot Smart Wallet NFT. */
  seedUtxo: { txHash: string; outputIndex: number };
  /** Protocol Settings policy & token name. */
  settingsPolicy: string;
  settingsTokenName: string;
  /** Admin credential (e.g. treasury multisig/key). */
  admin: Credential;
  /** Maximum lovelace allowed per spend transaction. */
  spendingLimitLovelace: bigint;
  walletTokenName?: string;
};

export class SmartWalletTreasury {
  readonly provider: GiftCardProvider;
  readonly network: NetworkInput;
  readonly networkId: 0 | 1;
  readonly wallet: TxWallet;
  readonly builder: TxBuilder;
  readonly walletTokenName: string;
  readonly walletScript: ReturnType<typeof smartWalletScript>;
  readonly walletScriptHash: string;
  readonly walletAddress: string;
  readonly spendingLimitScript: ReturnType<typeof lovelaceSpendingLimitScript>;
  readonly spendingLimitHash: string;

  constructor(config: SmartWalletTreasuryConfig) {
    this.provider = config.provider;
    this.network = config.network;
    this.networkId = networkConfig(config.network).networkId === 1 ? 1 : 0;
    this.wallet = config.wallet;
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
    this.walletScriptHash = resolveScriptHash(
      this.walletScript.code,
      this.walletScript.version,
    );
    this.walletAddress = smartWalletScriptAddress(
      this.walletScript,
      this.networkId,
    );

    this.spendingLimitScript = lovelaceSpendingLimitScript({
      wallet: { kind: "script", hash: this.walletScriptHash },
      walletTokenName: this.walletTokenName,
      bound: Number(config.spendingLimitLovelace),
    });
    this.spendingLimitHash = resolveScriptHash(
      this.spendingLimitScript.code,
      this.spendingLimitScript.version,
    );
  }

  async mintWalletToken(
    seedUtxo: UTxO,
    admin: Credential,
  ): Promise<BuiltTx> {
    const datum: WalletDatum = {
      spenders: [{ scriptHash: this.spendingLimitHash, data: { alternative: 0, fields: [] } }],
      depositors: [],
    };
    const parts = walletMintParts({
      script: this.walletScript,
      seedUtxo,
      walletTokenName: this.walletTokenName,
      datum,
      admin,
      networkId: this.networkId,
      registerScripts: [this.spendingLimitScript],
    });
    return this.builder.build(parts, { payer: this.wallet });
  }

  async deposit(walletUtxo: UTxO, amountLovelace: bigint): Promise<BuiltTx> {
    const datum: WalletDatum = {
      spenders: [
        { scriptHash: this.spendingLimitHash, data: { alternative: 0, fields: [] } },
      ],
      depositors: [],
    };
    const parts = walletDepositParts({
      script: this.walletScript,
      walletUtxo,
      datum,
      deposit: [{ unit: "lovelace", quantity: amountLovelace.toString() }],
    });
    return this.builder.build(parts, { payer: this.wallet });
  }

  async fetchTreasuryUtxos(): Promise<UTxO[]> {
    return this.provider.fetchAddressUTxOs(this.walletAddress);
  }

  /**
   * Atomically spends from the Smart Wallet (enforcing the Plutus V3
   * lovelace_spending_limit withdrawal script) and creates a LiquiVest
   * stream UTxO with an inline StreamDatum.
   */
  async createStreamFromSmartWallet(params: {
    contract: LiquiVestContract;
    treasuryUtxo: UTxO;
    /** Smart Wallet config settings reference (WalletConfig). */
    walletSettingsUtxo?: UTxO;
    /** Backward-compatible alias for walletSettingsUtxo. */
    settingsRefUtxo?: UTxO;
    beneficiaryAddress: string;
    amountLovelace: bigint;
    startTimeMs: number;
    endTimeMs: number;
    recoveryTimeMs?: number;
    revocable: boolean;
    signerKeyHashes: string[];
    preserveTreasuryStake?: boolean;
  }): Promise<BuiltTx> {
    const { pubKeyHash, scriptHash } = deserializeAddress(
      params.beneficiaryAddress,
    );
    const beneficiary: Credential = pubKeyHash
      ? { kind: "key", hash: pubKeyHash }
      : { kind: "script", hash: scriptHash! };

    const stakeHash = params.preserveTreasuryStake
      ? deserializeAddress(this.walletAddress).stakeCredentialHash || undefined
      : undefined;
    const streamAddr = params.contract.getStreamAddress(stakeHash);

    const streamDatum: StreamDatum = {
      schedule: {
        beneficiary,
        locker: { kind: "script", hash: this.walletScriptHash },
        vesting: [
          { policyId: "", assetName: "", total: params.amountLovelace },
        ],
        startTime: params.startTimeMs,
        endTime: params.endTimeMs,
        recoveryTime:
          params.recoveryTimeMs ?? params.endTimeMs + 365 * 24 * 60 * 60 * 1000,
      },
      revocable: params.revocable,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    const walletDatum: WalletDatum = {
      spenders: [
        { scriptHash: this.spendingLimitHash, data: { alternative: 0, fields: [] } },
      ],
      depositors: [],
    };

    const remainingWalletAssets = params.treasuryUtxo.output.amount.map((asset) => {
      if (asset.unit !== "lovelace") return asset;
      const remaining = BigInt(asset.quantity) - params.amountLovelace;
      if (remaining < 0n) {
        throw new Error("Treasury UTxO does not have enough lovelace for stream funding");
      }
      return { unit: "lovelace", quantity: remaining.toString() };
    });

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: params.treasuryUtxo,
        script: this.walletScript,
        redeemer: { data: walletSpendRedeemer() },
      }),
      invokeWithdrawalScript(this.spendingLimitScript),
      output({
        address: this.walletAddress,
        value: remainingWalletAssets,
        datum: { type: "inline", data: walletDatumToData(walletDatum) },
      }),
      output({
        address: streamAddr,
        value: [
          { unit: "lovelace", quantity: params.amountLovelace.toString() },
        ],
        datum: { type: "inline", data: streamDatumToData(streamDatum) },
      }),
      ...params.signerKeyHashes.map((keyHash) => guard.pubKey({ keyHash })),
    ];

    const refUtxo = params.walletSettingsUtxo ?? params.settingsRefUtxo;
    if (refUtxo) {
      parts.push(referenceInput({ utxo: refUtxo }));
    }

    return this.builder.build(parts, { payer: this.wallet });
  }
}

export async function launchWalletConfigSettings(params: {
  provider: GiftCardProvider;
  wallet: TxWallet;
  network: NetworkInput;
  members: string[];
  threshold: number;
}): Promise<{ built: BuiltTx; policyId: string; tokenName: string; address: string }> {
  const builder = new TxBuilder({
    network: params.network,
    provider: params.provider,
  });
  const { utxos, changeAddress } = await builder.readPayer(params.wallet);
  const seedUtxo = utxos[0];
  if (!seedUtxo) {
    throw new Error("Wallet has no UTxOs to seed WalletConfig settings");
  }
  const tokenName = stringToHex("wallet-settings");
  const { pubKeyHash } = deserializeAddress(changeAddress);
  if (!pubKeyHash) {
    throw new Error("Wallet change address has no payment key hash");
  }

  const script = settingsTypedScript({
    seedUtxo: { txHash: seedUtxo.txHash, outputIndex: seedUtxo.outputIndex },
    proposeAuth: { kind: "key", hash: pubKeyHash },
    applyAuth: { kind: "key", hash: pubKeyHash },
    applyDelay: 0,
    settingsTokenName: tokenName,
  });
  const policyId = resolveScriptHash(script.code, script.version);
  const networkId = networkConfig(params.network).networkId === 1 ? 1 : 0;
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
    applyAuth: { kind: "key", hash: pubKeyHash },
    networkId,
  });
  const built = await builder.build(parts, { payer: params.wallet });
  return {
    built,
    policyId,
    tokenName,
    address: settingsScriptAddress(script, networkId),
  };
}
