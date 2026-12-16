import { describe, expect, it } from "vitest";
import {
  mConStr0,
  mConStr1,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";

import {
  decodeSettings,
  launchSettings,
  type LiquiVestParams,
  MAINNET_MIN_APPLY_DELAY_MS,
  protocolSettingsData,
  resolveAuthCredential,
  type SettingsDeployment,
  settingsParams,
  settingsRefFor,
} from "./settings.js";

function encodeSettingsDatumCbor(params: LiquiVestParams, pending?: { params: LiquiVestParams; applyAfter: number }): string {
  const settingsDatum = mConStr0([
    protocolSettingsData(params),
    pending ? mConStr0([protocolSettingsData(pending.params)]) : mConStr1([]),
    pending ? mConStr0([pending.applyAfter]) : mConStr1([]),
  ]);
  return serializeData(settingsDatum);
}

describe("ProtocolSettings CBOR & Governance (LV-07)", () => {
  const payHash = "22".repeat(28);
  const stakeHash = "33".repeat(28);
  const scriptHash = "44".repeat(28);

  it("round-trips enterprise pubkey feeCollector address", () => {
    const addr = serializeAddressObj(pubKeyAddress(payHash), 0);
    const params: LiquiVestParams = {
      paused: false,
      buyoutFeeBps: 30,
      feeCollector: addr,
      maxValidityMs: 600_000,
    };
    const cbor = encodeSettingsDatumCbor(params);
    const { state } = decodeSettings(cbor, 0);
    expect(state.current).toEqual(params);
    expect(state.paused).toBe(false);
    expect(state.pending).toBeNull();
  });

  it("round-trips base pubkey address with stake key", () => {
    const addr = serializeAddressObj(pubKeyAddress(payHash, stakeHash, false), 0);
    const params: LiquiVestParams = {
      paused: true,
      buyoutFeeBps: 150,
      feeCollector: addr,
      maxValidityMs: 120_000,
    };
    const cbor = encodeSettingsDatumCbor(params);
    const { state } = decodeSettings(cbor, 0);
    expect(state.current).toEqual(params);
    expect(state.paused).toBe(true);
  });

  it("round-trips Multisig script enterprise and staked addresses (testnet & mainnet)", () => {
    const enterpriseScript = serializeAddressObj(scriptAddress(scriptHash), 0);
    const stakedScriptMainnet = serializeAddressObj(
      scriptAddress(scriptHash, stakeHash, true),
      1,
    );

    const p1: LiquiVestParams = {
      paused: false,
      buyoutFeeBps: 500,
      feeCollector: enterpriseScript,
      maxValidityMs: 60_000,
    };
    expect(decodeSettings(encodeSettingsDatumCbor(p1), 0).state.current).toEqual(p1);

    const p2: LiquiVestParams = {
      paused: false,
      buyoutFeeBps: 30,
      feeCollector: stakedScriptMainnet,
      maxValidityMs: 600_000,
    };
    const cbor2 = encodeSettingsDatumCbor(p2, {
      params: { ...p2, paused: true },
      applyAfter: 1_700_000_000_000,
    });
    const decoded2 = decodeSettings(cbor2, 1);
    expect(decoded2.state.current).toEqual(p2);
    expect(decoded2.state.pending?.paused).toBe(true);
    expect(decoded2.state.pending?.applyAfter).toBe(1_700_000_000_000);
  });

  it("rejects out-of-bounds buyoutFeeBps and maxValidityMs", () => {
    const addr = serializeAddressObj(pubKeyAddress(payHash), 0);
    expect(() =>
      protocolSettingsData({
        paused: false,
        buyoutFeeBps: 501,
        feeCollector: addr,
        maxValidityMs: 600_000,
      }),
    ).toThrow(/buyoutFeeBps/);

    expect(() =>
      protocolSettingsData({
        paused: false,
        buyoutFeeBps: 30,
        feeCollector: addr,
        maxValidityMs: 59_999,
      }),
    ).toThrow(/maxValidityMs/);
  });

  it("blocks launchSettings on mainnet when applyDelay < 24h (86_400_000 ms)", async () => {
    await expect(
      launchSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        applyDelay: MAINNET_MIN_APPLY_DELAY_MS - 1,
      }),
    ).rejects.toThrow(/Mainnet Settings deployment requires applyDelay >= 86400000/);

    await expect(
      launchSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        applyDelay: 0,
      }),
    ).rejects.toThrow(/Mainnet Settings deployment requires applyDelay >= 86400000/);
  });

  it("blocks launchSettings on mainnet with single key authCredential or missing feeCollector", async () => {
    await expect(
      launchSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
        feeCollector: undefined,
        authCredential: { kind: "script", hash: scriptHash },
      }),
    ).rejects.toThrow(/explicit feeCollector/);

    await expect(
      launchSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
        feeCollector: "addr1_test_collector",
        authCredential: { kind: "key", hash: payHash },
      }),
    ).rejects.toThrow(/kind 'script'/);
  });

  it("accepts mainnet multisig authCredential with explicit feeCollector and 24h delay", async () => {
    // Guard checks run before TxBuilder/wallet access, so dummy objects suffice
    // to prove the mainnet guards no longer reject valid configuration.
    const p = launchSettings({
      provider: {} as never,
      wallet: {} as never,
      network: "mainnet",
      applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
      feeCollector: "addr1_test_collector",
      authCredential: { kind: "script", hash: scriptHash },
    });
    await expect(p).rejects.not.toThrow(/Mainnet Settings deployment requires/);
  });

  it("supports authCredential (key & script Multisig) and legacy authKeyHash", () => {
    const legacy: SettingsDeployment = {
      seedUtxo: { txHash: "aa".repeat(32), outputIndex: 0 },
      authKeyHash: payHash,
      applyDelay: 0,
    };
    expect(resolveAuthCredential(legacy)).toEqual({ kind: "key", hash: payHash });
    expect(settingsParams(legacy).proposeAuth).toEqual({ kind: "key", hash: payHash });

    const multisig: SettingsDeployment = {
      seedUtxo: { txHash: "aa".repeat(32), outputIndex: 0 },
      authCredential: { kind: "script", hash: scriptHash },
      applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
    };
    expect(resolveAuthCredential(multisig)).toEqual({ kind: "script", hash: scriptHash });
    const ref = settingsRefFor(multisig, 1);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/i);
    expect(ref.address).toMatch(/^addr1/);
  });
});
