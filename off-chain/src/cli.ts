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
    const now = Date.now();
    const durationMs = Number(durationMinStr) * 60_000;
    const built = await contract.createStream({
      beneficiaryAddress,
      amountLovelace: BigInt(lovelaceStr),
      startTimeMs: now,
      endTimeMs: now + durationMs,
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
    const built = await contract.buyoutStream({
      streamUtxo: s.utxo,
      sellerAddress,
      feeCollectorAddress,
    });
    const outTx = await (await built.sign()).submit();
    console.log(`Bought out stream: ${outTx.txHash}`);
    await waitForTx(provider, outTx.txHash);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
