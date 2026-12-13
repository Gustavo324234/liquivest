import { deserializeAddress } from "@meshsdk/core";
import { bundledBlueprint } from "./blueprint.generated.js";
import { findValidator, lovelaceOfUtxo } from "./contract.js";
import {
  createLiquiVestContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

function hasBundledStreamValidator(): boolean {
  try {
    return findValidator(bundledBlueprint, "stream.spend").length > 0;
  } catch {
    return false;
  }
}

async function printStatus(): Promise<void> {
  if (!hasBundledStreamValidator()) {
    console.log("No stream.spend blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  console.log("Bundled on-chain blueprint: stream.spend ready.");
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings, contract } = await createLiquiVestContractFromEnv({
    env: env.env,
    deployment,
  });
  console.log(`Stream script hash: ${contract.streamScriptHash}`);
  console.log(`Base stream address: ${contract.getStreamAddress()}`);
  try {
    const state = await settings.read();
    console.log(
      `Settings: paused=${state.paused}, buyout_fee_bps=${state.current.buyoutFeeBps}, max_validity_ms=${state.current.maxValidityMs}`,
    );
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledStreamValidator()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

function requireDeployment() {
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No ${DEPLOYMENT_FILE} found. Run 'settings-init' first.`,
    );
  }
  return deployment;
}

async function findStreamUtxoByTxHash(
  contract: Awaited<ReturnType<typeof createLiquiVestContractFromEnv>>["contract"],
  txHash: string,
  stakeHash?: string,
) {
  const streams = await contract.fetchStreams(stakeHash);
  const found = streams.find((s) => s.utxo.input.txHash === txHash);
  if (!found) {
    throw new Error(`Stream UTxO for tx ${txHash} not found`);
  }
  return found;
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function parseBool(value: string | boolean | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  const v = value.toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(v)) return true;
  if (["0", "false", "no", "n", "off"].includes(v)) return false;
  throw new Error(`${name} must be a boolean (true/false)`);
}

function parseFeeCollector(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^[0-9a-fA-F]{56}$/.test(v)) return v.toLowerCase();
  try {
    const { pubKeyHash } = deserializeAddress(v);
    if (!pubKeyHash || !/^[0-9a-fA-F]{56}$/.test(pubKeyHash)) {
      throw new Error("missing pubKeyHash");
    }
    return pubKeyHash.toLowerCase();
  } catch {
    throw new Error("fee-collector must be a 28-byte key hash (56 hex chars) or a bech32 address with a payment key");
  }
}

function formatSettingsState(state: Awaited<ReturnType<Awaited<ReturnType<typeof createLiquiVestContractFromEnv>>["settings"]["read"]>>) {
  const lines = [
    `paused: ${state.current.paused}`,
    `buyout_fee_bps: ${state.current.buyoutFeeBps}`,
    `fee_collector: ${state.current.feeCollector}`,
    `max_validity_ms: ${state.current.maxValidityMs}`,
  ];
  if (state.pending) {
    const now = Date.now();
    lines.push(`pending.paused: ${state.pending.paused}`);
    lines.push(`pending.buyout_fee_bps: ${state.pending.params.buyoutFeeBps}`);
    lines.push(`pending.fee_collector: ${state.pending.params.feeCollector}`);
    lines.push(`pending.max_validity_ms: ${state.pending.params.maxValidityMs}`);
    lines.push(`pending.apply_after_ms: ${state.pending.applyAfter}`);
    lines.push(`pending.apply_after: ${new Date(state.pending.applyAfter).toISOString()}`);
    lines.push(`pending.applicable_now: ${now >= state.pending.applyAfter}`);
  } else {
    lines.push("pending: none");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const [cmd = "status", ...args] = process.argv.slice(2);

  if (cmd === "status") {
    await printStatus();
    return;
  }

  const env = requireEnv();

  if (cmd === "settings-init") {
    const applyDelay = Number(args[0] ?? 0);
    const { wallet, provider } = await createWalletFromEnv(env);
    const addr = await wallet.getChangeAddress();
    if (await topupOnDevnet(provider, addr, "1000")) {
      await waitForTx(provider, (await wallet.getUtxos())[0]?.input.txHash ?? "", addr).catch(() => {});
    }
    const network = await resolveNetwork(env, provider);
    const { built, deployment } = await launchSettings({
      provider,
      wallet,
      network,
      applyDelay,
    });
    const signed = await built.sign();
    const submitted = await signed.submit();
    saveDeployment(deployment);
    console.log(`Settings launched: ${submitted.txHash}`);
    await waitForTx(provider, submitted.txHash);
    return;
  }

  const deployment = requireDeployment();
  const { contract, settings, wallet, provider } =
    await createLiquiVestContractFromEnv({ env, deployment });

  if (cmd === "settings-show") {
    const state = await settings.read();
    console.log(formatSettingsState(state));
    return;
  }

  if (cmd === "settings-propose") {
    const flags = parseFlags(args);
    const state = await settings.read();
    const next = { ...state.current };

    const paused = parseBool(flags.paused, "--paused");
    if (paused !== undefined) next.paused = paused;

    if (flags["buyout-fee-bps"] !== undefined) {
      const bps = Number(flags["buyout-fee-bps"]);
      if (!Number.isInteger(bps) || bps < 0 || bps > 500) {
        throw new Error("--buyout-fee-bps must be an integer between 0 and 500");
      }
      next.buyoutFeeBps = bps;
    }

    const feeCollector = parseFeeCollector(flags["fee-collector"] as string | undefined);
    if (feeCollector) next.feeCollector = feeCollector;

    if (flags["max-validity-ms"] !== undefined) {
      const ms = Number(flags["max-validity-ms"]);
      if (!Number.isInteger(ms) || ms < 60_000) {
        throw new Error("--max-validity-ms must be an integer >= 60000 (1 minute floor)");
      }
      next.maxValidityMs = ms;
    }

    const unchanged =
      next.paused === state.current.paused &&
      next.buyoutFeeBps === state.current.buyoutFeeBps &&
      next.feeCollector === state.current.feeCollector &&
      next.maxValidityMs === state.current.maxValidityMs;
    if (unchanged) {
      throw new Error("No settings changes provided. Use --paused, --buyout-fee-bps, --fee-collector, --max-validity-ms");
    }

    const { built, applyAfter } = await settings.proposeParams(next);
    const pTx = await (await built.sign()).submit();
    console.log(`Proposed settings: ${pTx.txHash}`);
    console.log(`applyAfter: ${applyAfter} (${new Date(applyAfter).toISOString()})`);
    console.log("Proposed params:");
    console.log(formatSettingsState({ current: next, paused: next.paused, pending: null }));
    await waitForTx(provider, pTx.txHash);

    if (flags.wait === true || flags["wait-apply"] === true) {
      await waitUntil(provider, applyAfter);
      const aBuilt = await settings.apply();
      const aTx = await (await aBuilt.sign()).submit();
      console.log(`Applied settings: ${aTx.txHash}`);
      await waitForTx(provider, aTx.txHash);
    } else {
      console.log("Run 'settings-apply' after applyAfter to make it current.");
    }
    return;
  }

  if (cmd === "settings-apply") {
    const flags = parseFlags(args);
    const state = await settings.read();
    if (!state.pending) throw new Error("No pending settings proposal to apply");
    if (Date.now() < state.pending.applyAfter && flags.wait !== true) {
      throw new Error(`Pending proposal not applicable yet. applyAfter=${state.pending.applyAfter} (${new Date(state.pending.applyAfter).toISOString()}). Use --wait to wait.`);
    }
    if (Date.now() < state.pending.applyAfter) {
      await waitUntil(provider, state.pending.applyAfter);
    }
    const aBuilt = await settings.apply();
    const aTx = await (await aBuilt.sign()).submit();
    console.log(`Applied settings: ${aTx.txHash}`);
    await waitForTx(provider, aTx.txHash);
    return;
  }

  if (cmd === "pause" || cmd === "unpause") {
    const paused = cmd === "pause";
    const { built, applyAfter } = await settings.proposePaused(paused);
    const pTx = await (await built.sign()).submit();
    console.log(`Proposed pause=${paused}: ${pTx.txHash}`);
    await waitForTx(provider, pTx.txHash);
    await waitUntil(provider, applyAfter);
    const aBuilt = await settings.apply();
    const aTx = await (await aBuilt.sign()).submit();
    console.log(`Applied pause=${paused}: ${aTx.txHash}`);
    await waitForTx(provider, aTx.txHash);
    return;
  }

  if (cmd === "streams") {
    const stakeHash = args[0];
    const streams = await contract.fetchStreams(stakeHash);
    for (const s of streams) {
      console.log(
        `${s.utxo.input.txHash}#${s.utxo.input.outputIndex} | ${lovelaceOfUtxo(s.utxo)} lovelace | revocable=${s.datum.revocable} | buyoutAsk=${s.datum.buyoutAsk ?? "none"}`,
      );
    }
    return;
  }

  if (cmd === "create-stream") {
    const [beneficiaryAddress, lovelaceStr, durationMinStr = "10", revocableStr = "true"] = args;
    if (!beneficiaryAddress || !lovelaceStr) {
      throw new Error("Usage: create-stream <beneficiaryAddress> <lovelace> [durationMin] [revocable]");
    }
    const amountLovelace = BigInt(lovelaceStr);
    if (amountLovelace <= 0n) throw new Error("lovelace must be > 0");
    const durationMin = Number(durationMinStr);
    if (!Number.isFinite(durationMin) || durationMin <= 0) {
      throw new Error("durationMin must be a positive number");
    }
    const now = Date.now();
    const durationMs = Math.round(durationMin * 60_000);
    const startTimeMs = now;
    const endTimeMs = now + durationMs;
    const recoveryTimeMs = endTimeMs + 365 * 24 * 60 * 60 * 1000;
    if (!(startTimeMs < endTimeMs && endTimeMs < recoveryTimeMs)) {
      throw new Error("Invalid schedule: require startTime < endTime < recoveryTime");
    }
    const built = await contract.createStream({
      beneficiaryAddress,
      amountLovelace,
      startTimeMs,
      endTimeMs,
      recoveryTimeMs,
      revocable: revocableStr !== "false",
    });
    const out = await (await built.sign()).submit();
    console.log(`Stream created: ${out.txHash}`);
    await waitForTx(provider, out.txHash);
    return;
  }

  if (cmd === "claim") {
    const [txHash, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.claimStream({ streamUtxo: s.utxo });
    const outTx = await (await built.sign()).submit();
    console.log(`Claimed: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "cancel") {
    const [txHash, beneficiaryAddress, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.cancelStream({
      streamUtxo: s.utxo,
      beneficiaryAddress,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Cancelled: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "revoke") {
    const [txHash, beneficiaryAddress, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.revokeStream({
      streamUtxo: s.utxo,
      beneficiaryAddress,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Revoked: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "confirm") {
    const [txHash, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.confirmStream({ streamUtxo: s.utxo });
    const outTx = await (await built.sign()).submit();
    console.log(`Confirmed: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "top-up") {
    const [txHash, addedLovelace, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.topUp({
      streamUtxo: s.utxo,
      addedLovelace: BigInt(addedLovelace),
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Stream topped up: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "transfer") {
    const [txHash, newBeneficiaryPkh, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.transferBeneficiary({
      streamUtxo: s.utxo,
      newBeneficiary: { kind: "key", hash: newBeneficiaryPkh },
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Beneficiary transferred: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "list-buyout") {
    const [txHash, askLovelace, stakeHash, deadlineMs] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.listForBuyout({
      streamUtxo: s.utxo,
      askLovelace: BigInt(askLovelace),
      deadline: deadlineMs ? Number(deadlineMs) : undefined,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Listed for buyout: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "cancel-buyout") {
    const [txHash, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.cancelBuyout({ streamUtxo: s.utxo });
    const outTx = await (await built.sign()).submit();
    console.log(`Cancelled buyout: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "buyout") {
    const [txHash, sellerAddress, feeCollectorAddress, stakeHash] = args;
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const seller = contract.resolveSellerAddress(s.datum, sellerAddress);
    const feeCollector = await contract.resolveFeeCollectorAddress(feeCollectorAddress);
    console.log(`Using seller: ${seller}`);
    console.log(`Using fee collector: ${feeCollector.address}`);
    const built = await contract.buyoutStream({
      streamUtxo: s.utxo,
      sellerAddress: seller,
      feeCollectorAddress: feeCollector.address,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Bought out stream: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "accept-offer") {
    const [
      txHash,
      priceLovelace,
      buyerKeyHash,
      sellerAddress,
      feeCollectorAddress,
      stakeHash,
    ] = args;
    if (!priceLovelace || !buyerKeyHash) {
      throw new Error("Usage: accept-offer <txHash> <priceLovelace> <buyerKeyHash> [sellerAddress] [feeCollectorAddress] [stakeHash]");
    }
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const seller = contract.resolveSellerAddress(s.datum, sellerAddress);
    const feeCollector = await contract.resolveFeeCollectorAddress(feeCollectorAddress);
    console.log(`Using seller: ${seller}`);
    console.log(`Using fee collector: ${feeCollector.address}`);
    const built = await contract.acceptOffer({
      streamUtxo: s.utxo,
      priceLovelace: BigInt(priceLovelace),
      sellerAddress: seller,
      feeCollectorAddress: feeCollector.address,
      buyerKeyHash,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Accepted offer: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "split") {
    const [txHash, splitBpsStr, stakeHash] = args;
    if (!txHash || !splitBpsStr) {
      throw new Error("Usage: split <txHash> <splitBps> [stakeHash]");
    }
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.splitStream({
      streamUtxo: s.utxo,
      splitBps: Number(splitBpsStr),
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Split stream: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  if (cmd === "mutual-settle") {
    const [txHash, settleLovelace, stakeHash] = args;
    if (!txHash || !settleLovelace) {
      throw new Error("Usage: mutual-settle <txHash> <settleLovelace> [stakeHash]");
    }
    const s = await findStreamUtxoByTxHash(contract, txHash, stakeHash);
    const built = await contract.mutualEarlySettle({
      streamUtxo: s.utxo,
      settleLovelace: BigInt(settleLovelace),
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Mutually settled stream early: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
