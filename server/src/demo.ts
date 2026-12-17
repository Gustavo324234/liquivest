/**
 * LV-16: Preprod demo sandbox service.
 *
 * The demo wallet (from `LIQUIVEST_DEMO_MNEMONIC`, preprod only) funds test
 * wallets, creates demo streams toward the connected wallet, and acts as the
 * locker counterparty for `MutualEarlySettle`.
 *
 * Nothing here runs on mainnet: the service refuses to start without a
 * preprod demo config. Chain mutations are serialized by the demo routes
 * through SQLite locks.
 */
import {
  ForgeScript,
  TxBuilder,
  mint,
  output,
  resolveScriptHash,
  stringToHex,
} from "@meshsdk/core";
import {
  extractAddressCredentials,
  LiquiVestContract,
  type StreamDatum,
} from "liquivest-off-chain";
import { createWalletFromEnv } from "liquivest-off-chain/node";

import type { OutRef } from "./chain.js";
import type { ServerConfig } from "./config.js";

/** Hex token name of the Settings NFT ("settings"). */
const SETTINGS_TOKEN_NAME = "73657474696e6773";
const DEMO_FUND_LOVELACE = 20_000_000n;
const DEMO_COLLATERAL_LOVELACE = 5_000_000n;
const DEMO_TOKEN_NAME = "tUSDM";
const DEMO_TOKEN_QUANTITY = 1000n;
const DEMO_STREAM_LOVELACE = 10_000_000n;
const DEMO_STREAM_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_DEMO_SETTLE_LOVELACE = 5_000_000n;

export type DemoFundResult = {
  txHash: string;
  fundedLovelace: number;
  collateralLovelace: number;
  tokenUnit?: string;
  tokenQuantity?: string;
};

export type DemoStreamResult = {
  txHash: string;
  streamRef: OutRef;
};

export type DemoSettleResult = {
  txHash: string;
  txCbor: string;
  settleAmount: string;
};

export interface DemoService {
  fund(params: { network: "preprod"; address: string }): Promise<DemoFundResult>;
  stream(params: {
    network: "preprod";
    beneficiaryAddress: string;
  }): Promise<DemoStreamResult>;
  settle(params: {
    network: "preprod";
    streamRef: OutRef;
    beneficiaryAddress: string;
    settleAmount?: bigint;
  }): Promise<DemoSettleResult>;
}

/** VF-19: request/settlement validation failure, mapped to HTTP 400. */
export class DemoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DemoValidationError";
  }
}

/**
 * VF-19: a demo settlement is only allowed on a stream locked at the
 * LiquiVest script whose locker is the demo wallet and whose beneficiary is
 * the requesting address.
 */
export function validateDemoSettleTarget(params: {
  datum: StreamDatum;
  streamAddress: string;
  demoAddress: string;
  beneficiaryAddress: string;
  scriptHash: string;
}): void {
  const { payment: scriptPayment } = extractAddressCredentials(
    params.streamAddress,
  );
  if (
    scriptPayment.kind !== "script" ||
    scriptPayment.hash.toLowerCase() !== params.scriptHash.toLowerCase()
  ) {
    throw new DemoValidationError("UTxO is not a LiquiVest stream");
  }
  const lockerCred = extractAddressCredentials(params.demoAddress).payment;
  const locker = params.datum.schedule.locker;
  if (
    locker.kind !== lockerCred.kind ||
    locker.hash.toLowerCase() !== lockerCred.hash.toLowerCase()
  ) {
    throw new DemoValidationError("Stream locker is not the demo wallet");
  }
  const beneficiaryCred = extractAddressCredentials(params.beneficiaryAddress)
    .payment;
  const beneficiary = params.datum.schedule.beneficiary;
  if (
    beneficiary.kind !== beneficiaryCred.kind ||
    beneficiary.hash.toLowerCase() !== beneficiaryCred.hash.toLowerCase()
  ) {
    throw new DemoValidationError("Beneficiary does not match the stream");
  }
}

type DemoContext = Awaited<ReturnType<typeof initContext>>;

async function initContext(config: ServerConfig) {
  const net = config.networks.preprod;
  const demo = net?.demo;
  if (!net || !demo) {
    throw new Error("Demo sandbox is not enabled");
  }
  const indexer =
    net.indexers.find((i) => i.provider === "blockfrost") ??
    net.indexers.find((i) => i.provider === "koios");
  if (!indexer) {
    throw new Error("Demo sandbox needs a Blockfrost or Koios provider");
  }
  const providerConfig =
    indexer.provider === "blockfrost"
      ? {
          kind: "blockfrost" as const,
          url: indexer.url,
          projectId: indexer.apiKey,
        }
      : {
          kind: "koios" as const,
          network: "preprod" as const,
          apiKey: indexer.apiKey,
        };
  const { wallet, provider } = await createWalletFromEnv({
    network: "preprod",
    networkId: 0,
    provider: providerConfig,
    mnemonic: demo.mnemonic,
  });
  const contract = new LiquiVestContract({
    provider,
    network: "preprod",
    wallet,
    settings: {
      policyId: net.settingsPolicyId,
      tokenName: SETTINGS_TOKEN_NAME,
      address: net.settingsAddress,
    },
  });
  return { wallet, provider, contract, net };
}

/**
 * Build the production demo service. The demo wallet is created lazily on
 * the first request, so disabled networks and tests never touch a mnemonic.
 */
export function createDemoService(config: ServerConfig): DemoService {
  let contextPromise: Promise<DemoContext> | null = null;
  function getContext(): Promise<DemoContext> {
    if (!contextPromise) {
      contextPromise = initContext(config).catch((err) => {
        contextPromise = null;
        throw err;
      });
    }
    return contextPromise;
  }

  return {
    async fund({ address }) {
      const { wallet, provider } = await getContext();
      const changeAddress = await wallet.getChangeAddress();
      const builder = new TxBuilder({ network: "preprod", provider });
      const forgingScript = ForgeScript.withOneSignature(changeAddress);
      const policyId = resolveScriptHash(forgingScript);
      const assetNameHex = stringToHex(DEMO_TOKEN_NAME);
      const unit = `${policyId}${assetNameHex}`;
      const built = await builder.build(
        [
          mint.native({
            script: forgingScript,
            assets: { [assetNameHex]: DEMO_TOKEN_QUANTITY },
          }),
          output({
            address,
            value: [
              { unit: "lovelace", quantity: DEMO_FUND_LOVELACE.toString() },
              { unit, quantity: DEMO_TOKEN_QUANTITY.toString() },
            ],
          }),
          // Pure ADA UTxO reserved for collateral.
          output({
            address,
            value: [
              {
                unit: "lovelace",
                quantity: DEMO_COLLATERAL_LOVELACE.toString(),
              },
            ],
          }),
        ],
        { payer: wallet },
      );
      const signed = await built.sign();
      const submitted = await signed.submit();
      return {
        txHash: submitted.txHash,
        fundedLovelace: Number(DEMO_FUND_LOVELACE),
        collateralLovelace: Number(DEMO_COLLATERAL_LOVELACE),
        tokenUnit: unit,
        tokenQuantity: DEMO_TOKEN_QUANTITY.toString(),
      };
    },

    async stream({ beneficiaryAddress }) {
      const { contract } = await getContext();
      const now = Date.now();
      const built = await contract.createStream({
        beneficiaryAddress,
        amountLovelace: DEMO_STREAM_LOVELACE,
        startTimeMs: now,
        endTimeMs: now + DEMO_STREAM_DURATION_MS,
        revocable: false,
      });
      const signed = await built.sign();
      const submitted = await signed.submit();
      const streamAddress = contract.getStreamAddress();
      const streamOutput = built.outputs.find(
        (o) => o.address === streamAddress,
      );
      if (!streamOutput) {
        throw new Error("Demo stream output was not found in the built transaction");
      }
      return {
        txHash: submitted.txHash,
        streamRef: {
          txHash: submitted.txHash,
          outputIndex: streamOutput.outputIndex,
        },
      };
    },

    async settle({ streamRef, beneficiaryAddress, settleAmount }) {
      const { wallet, provider, contract, net } = await getContext();
      const utxos = await provider.fetchUTxOs(
        streamRef.txHash,
        streamRef.outputIndex,
      );
      const streamUtxo = utxos.find(
        (u) =>
          u.input.txHash.toLowerCase() === streamRef.txHash.toLowerCase() &&
          u.input.outputIndex === streamRef.outputIndex,
      );
      if (!streamUtxo) {
        throw new Error("Demo stream UTxO was not found on chain");
      }
      const decoded = contract.decodeStreamUtxo(streamUtxo);
      // VF-19: only settle demo-owned LiquiVest streams for the requesting beneficiary.
      const lockerAddress = await wallet.getChangeAddress();
      validateDemoSettleTarget({
        datum: decoded.datum,
        streamAddress: streamUtxo.output.address,
        demoAddress: lockerAddress,
        beneficiaryAddress,
        scriptHash: net.scriptHash,
      });
      const asset = decoded.datum.schedule.vesting[0];
      const isAda =
        !asset ||
        (asset.policyId === "" || asset.policyId === "lovelace") &&
          (asset.assetName === "" || asset.assetName === "lovelace");
      const assetUnit = isAda
        ? "lovelace"
        : `${asset!.policyId}${asset!.assetName}`;
      const locked =
        BigInt(
          streamUtxo.output.amount.find((a) => a.unit === assetUnit)?.quantity ??
            "0",
        ) || 0n;
      let amount = settleAmount;
      if (amount === undefined) {
        amount = isAda
          ? locked / 2n > MIN_DEMO_SETTLE_LOVELACE
            ? locked / 2n
            : MIN_DEMO_SETTLE_LOVELACE
          : locked / 2n;
      }
      if (amount <= 0n || amount > locked) {
        throw new Error("settleAmount is out of range for this stream");
      }
      const built = await contract.mutualEarlySettle({
        streamUtxo,
        settleAmount: amount,
        lockerAddress,
      });
      // Demo wallet signs its side as locker; the connected wallet co-signs
      // after running verifySettlementTx locally.
      await built.sign();
      return {
        txHash: built.txHash,
        txCbor: built.partialTx,
        settleAmount: amount.toString(),
      };
    },
  };
}
