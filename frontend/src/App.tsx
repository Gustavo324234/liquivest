import { useCallback, useEffect, useMemo, useState } from "react";
import { BrowserWallet, deserializeAddress } from "@meshsdk/core";
import {
  computeBuyoutSplit,
  type DecodedStream,
  launchSettings,
  LiquiVestContract,
  ProtocolSettings,
  type SettingsDeployment,
  type SettingsState,
} from "liquivest-off-chain";
import { createFrontendProvider } from "./provider.ts";

const cardStyle: React.CSSProperties = {
  background: "#131a2f",
  border: "1px solid #26314f",
  borderRadius: 10,
  padding: 16,
  marginBottom: 16,
};

const btnStyle: React.CSSProperties = {
  background: "#2563eb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  padding: "8px 14px",
  cursor: "pointer",
  fontWeight: 600,
};

const inputStyle: React.CSSProperties = {
  background: "#0b1020",
  color: "#e5e7eb",
  border: "1px solid #334155",
  borderRadius: 6,
  padding: "8px 10px",
  width: "100%",
  boxSizing: "border-box",
};

type FilterMode = "all" | "payer" | "beneficiary" | "buyout";

export default function App() {
  const { provider, label: providerLabel, network } = useMemo(
    () => createFrontendProvider(),
    [],
  );

  const [walletNames, setWalletNames] = useState<string[]>([]);
  const [selectedWallet, setSelectedWallet] = useState("eternl");
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [address, setAddress] = useState("");
  const [pkh, setPkh] = useState("");
  const [stakeHash, setStakeHash] = useState("");
  const [networkOk, setNetworkOk] = useState(true);

  const [deployment, setDeployment] = useState<SettingsDeployment | null>(() => {
    const saved = localStorage.getItem("liquivest_settings_deployment");
    return saved ? (JSON.parse(saved) as SettingsDeployment) : null;
  });
  const [settingsState, setSettingsState] = useState<SettingsState | null>(null);
  const [streams, setStreams] = useState<DecodedStream[]>([]);
  const [filter, setFilter] = useState<FilterMode>("all");

  // Create stream form
  const [benAddr, setBenAddr] = useState("");
  const [amountAda, setAmountAda] = useState("20");
  const [durationMin, setDurationMin] = useState("15");
  const [revocable, setRevocable] = useState(true);
  const [preserveStake, setPreserveStake] = useState(true);

  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [lastTxHash, setLastTxHash] = useState("");

  useEffect(() => {
    const ws = BrowserWallet.getInstalledWallets();
    const names = ws.map((w) => w.name);
    setWalletNames(names);
    if (names.length > 0 && !names.includes("eternl")) {
      setSelectedWallet(names[0]);
    }
  }, []);

  const contract = useMemo(() => {
    if (!wallet || !deployment) return null;
    const settings = new ProtocolSettings({
      provider,
      wallet,
      network,
      deployment,
    });
    return new LiquiVestContract({
      provider,
      network,
      wallet,
      settings: settings.ref,
    });
  }, [wallet, deployment, provider, network]);

  const settingsClient = useMemo(() => {
    if (!wallet || !deployment) return null;
    return new ProtocolSettings({ provider, wallet, network, deployment });
  }, [wallet, deployment, provider, network]);

  const refreshData = useCallback(async () => {
    if (!contract || !settingsClient) return;
    try {
      const s = await settingsClient.read();
      setSettingsState(s);
    } catch {
      // Settings not yet indexed
    }
    try {
      const baseStreams = await contract.fetchStreams();
      const stakedStreams = stakeHash
        ? await contract.fetchStreams(stakeHash)
        : [];
      const seen = new Set<string>();
      const merged: DecodedStream[] = [];
      for (const item of [...stakedStreams, ...baseStreams]) {
        const key = `${item.utxo.input.txHash}#${item.utxo.input.outputIndex}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(item);
        }
      }
      setStreams(merged);
    } catch {
      // Ignore transient fetch errors
    }
  }, [contract, settingsClient, stakeHash]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  async function connectWallet() {
    setBusy(true);
    setStatusMsg("Connecting wallet...");
    try {
      const bw = await BrowserWallet.enable(selectedWallet);
      const netId = await bw.getNetworkId();
      setNetworkOk(netId === 0);
      const addr = await bw.getChangeAddress();
      const info = deserializeAddress(addr);
      setWallet(bw);
      setAddress(addr);
      setPkh(info.pubKeyHash);
      setStakeHash(info.stakeCredentialHash);
      setStatusMsg(
        netId === 0
          ? `Connected ${selectedWallet} (Preprod)`
          : "Warning: Wallet is not on Preprod (networkId !== 0)",
      );
    } catch (e) {
      setStatusMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitBuiltTx(
    label: string,
    buildFn: () => Promise<{ sign: () => Promise<unknown>; submit: () => Promise<unknown>; txHash: string }>,
  ) {
    setBusy(true);
    setStatusMsg(`${label}: building transaction...`);
    try {
      const built = await buildFn();
      setStatusMsg(`${label}: awaiting CIP-30 signature...`);
      await built.sign();
      await built.submit();
      const txHash = built.txHash;
      setLastTxHash(txHash);
      setStatusMsg(`${label}: submitted ${txHash.slice(0, 12)}...`);
      setTimeout(refreshData, 4000);
    } catch (e) {
      setStatusMsg(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleInitSettings() {
    if (!wallet) return;
    setBusy(true);
    setStatusMsg("Launching ProtocolSettings (30 bps)...");
    try {
      const { built, deployment: dep } = await launchSettings({
        provider,
        wallet,
        network,
        applyDelay: 0,
        buyoutFeeBps: 30,
      });
      await built.sign();
      await built.submit();
      const txHash = built.txHash;
      localStorage.setItem("liquivest_settings_deployment", JSON.stringify(dep));
      setDeployment(dep);
      setLastTxHash(txHash);
      setStatusMsg(`Settings launched: ${txHash}`);
    } catch (e) {
      setStatusMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePause() {
    if (!settingsClient || !settingsState) return;
    const nextPaused = !settingsState.paused;
    await submitBuiltTx(nextPaused ? "Propose Pause" : "Propose Unpause", async () => {
      const { built } = await settingsClient.proposePaused(nextPaused);
      return built;
    });
  }

  async function handleApplySettings() {
    if (!settingsClient) return;
    await submitBuiltTx("Apply Settings", () => settingsClient.apply());
  }

  async function handleCreateStream(e: React.FormEvent) {
    e.preventDefault();
    if (!contract) return;
    const now = Date.now();
    const durationMs = Number(durationMin) * 60_000;
    const amountLovelace = BigInt(Math.floor(Number(amountAda) * 1_000_000));
    await submitBuiltTx("Create Stream", () =>
      contract.createStream({
        beneficiaryAddress: benAddr.trim(),
        amountLovelace,
        startTimeMs: now,
        endTimeMs: now + durationMs,
        revocable,
        preserveCallerStake: preserveStake,
      }),
    );
  }

  const filteredStreams = streams.filter((s) => {
    if (filter === "payer") return s.datum.schedule.locker.hash === pkh;
    if (filter === "beneficiary") return s.datum.schedule.beneficiary.hash === pkh;
    if (filter === "buyout") return s.datum.buyoutAsk !== null;
    return true;
  });

  const nowMs = Date.now();

  return (
    <div style={{ maxWidth: 1080, margin: "0 auto", padding: 24 }}>
      {/* Top Bar */}
      <div style={{ ...cardStyle, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>LiquiVest</h1>
          <div style={{ fontSize: 13, color: "#94a3b8" }}>
            Provider: <strong>{providerLabel}</strong> |{" "}
            {settingsState ? (
              <>
                Protocol:{" "}
                <strong style={{ color: settingsState.paused ? "#f87171" : "#4ade80" }}>
                  {settingsState.paused ? "PAUSED" : "LIVE"}
                </strong>{" "}
                | Fee: {(settingsState.current.buyoutFeeBps / 100).toFixed(2)}% (1.5 ADA min)
              </>
            ) : (
              "Settings: not initialized"
            )}
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <select
            value={selectedWallet}
            onChange={(e) => setSelectedWallet(e.target.value)}
            style={{ ...inputStyle, width: 130 }}
          >
            {(walletNames.length > 0 ? walletNames : ["eternl", "lace"]).map((w) => (
              <option key={w} value={w}>{w}</option>
            ))}
          </select>
          <button style={btnStyle} onClick={connectWallet} disabled={busy}>
            {address ? `${address.slice(0, 12)}...${address.slice(-6)}` : "Connect Wallet"}
          </button>
          {wallet && !deployment && (
            <button style={{ ...btnStyle, background: "#059669" }} onClick={handleInitSettings} disabled={busy}>
              Init Settings
            </button>
          )}
          {wallet && settingsState && (
            <>
              <button style={{ ...btnStyle, background: "#d97706" }} onClick={handleTogglePause} disabled={busy}>
                {settingsState.paused ? "Propose Unpause" : "Propose Pause"}
              </button>
              {settingsState.pending && (
                <button style={{ ...btnStyle, background: "#059669" }} onClick={handleApplySettings} disabled={busy}>
                  Apply Pending
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!networkOk && (
        <div style={{ ...cardStyle, borderColor: "#ef4444", color: "#fca5a5" }}>
          Connected wallet is not on Cardano Preprod (networkId !== 0). Please switch to Preprod.
        </div>
      )}

      {statusMsg && (
        <div style={{ ...cardStyle, borderColor: "#3b82f6", fontSize: 14 }}>
          {statusMsg}{" "}
          {lastTxHash && (
            <a
              href={`https://preprod.cardanoscan.io/transaction/${lastTxHash}`}
              target="_blank"
              rel="noreferrer"
              style={{ color: "#60a5fa", marginLeft: 8 }}
            >
              View on Cardanoscan
            </a>
          )}
        </div>
      )}

      {/* Create Stream Form */}
      <form onSubmit={handleCreateStream} style={cardStyle}>
        <h2 style={{ marginTop: 0, fontSize: 17 }}>Create Vesting Stream</h2>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 12 }}>
          <div>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>Beneficiary Address (Preprod)</label>
            <input
              style={inputStyle}
              placeholder="addr_test1..."
              value={benAddr}
              onChange={(e) => setBenAddr(e.target.value)}
              required
            />
          </div>
          <div>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>Amount (ADA)</label>
            <input
              style={inputStyle}
              type="number"
              min="5"
              step="1"
              value={amountAda}
              onChange={(e) => setAmountAda(e.target.value)}
              required
            />
          </div>
          <div>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>Duration (min)</label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                style={inputStyle}
                type="number"
                min="1"
                value={durationMin}
                onChange={(e) => setDurationMin(e.target.value)}
                required
              />
              {["3", "15", "60"].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setDurationMin(m)}
                  style={{ ...btnStyle, padding: "6px 8px", background: "#334155", fontSize: 12 }}
                >
                  {m}m
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 20, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={revocable} onChange={(e) => setRevocable(e.target.checked)} />
            Revocable (Escrow / Fair Clawback)
          </label>
          <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={preserveStake} onChange={(e) => setPreserveStake(e.target.checked)} />
            Preserve Treasury StakeCredential
          </label>
          <button type="submit" style={btnStyle} disabled={!contract || busy}>
            Create Stream
          </button>
        </div>
      </form>

      {/* Streams Table + Factoring Market */}
      <div style={cardStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>On-Chain Streams & Factoring Market</h2>
          <div style={{ display: "flex", gap: 6 }}>
            {(["all", "payer", "beneficiary", "buyout"] as FilterMode[]).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                style={{
                  ...btnStyle,
                  padding: "6px 10px",
                  fontSize: 12,
                  background: filter === f ? "#2563eb" : "#1e293b",
                }}
              >
                {f === "all" ? "All" : f === "payer" ? "As Payer" : f === "beneficiary" ? "As Beneficiary" : "Listed for Buyout"}
              </button>
            ))}
            <button onClick={refreshData} style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#334155" }}>
              Refresh
            </button>
          </div>
        </div>

        {filteredStreams.length === 0 ? (
          <div style={{ color: "#94a3b8", fontSize: 14 }}>
            {contract ? "No active streams found." : "Connect wallet and initialize Settings to view streams."}
          </div>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {filteredStreams.map((s) => {
              const id = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
              const totalAda = Number(s.lovelace) / 1_000_000;
              const { startTime, endTime } = s.datum.schedule;
              const pct = Math.max(0, Math.min(100, ((nowMs - startTime) / (endTime - startTime)) * 100));
              const askAda = s.datum.buyoutAsk ? Number(s.datum.buyoutAsk) / 1_000_000 : null;
              const discountPct = askAda ? (((totalAda - askAda) / totalAda) * 100).toFixed(1) : null;
              const split = s.datum.buyoutAsk && settingsState
                ? computeBuyoutSplit(s.datum.buyoutAsk, settingsState.current.buyoutFeeBps)
                : null;

              return (
                <div key={id} style={{ background: "#0b1020", border: "1px solid #1e293b", borderRadius: 8, padding: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{totalAda.toFixed(2)} ADA</strong>{" "}
                      <span style={{ fontSize: 12, color: "#94a3b8" }}>({pct.toFixed(0)}% vested)</span>{" "}
                      <span style={{ fontSize: 12, padding: "2px 6px", borderRadius: 4, background: s.datum.revocable ? "#78350f" : "#14532d" }}>
                        {s.datum.revocable ? "Revocable" : "Confirmed"}
                      </span>
                      {askAda !== null && (
                        <span style={{ fontSize: 12, marginLeft: 6, padding: "2px 6px", borderRadius: 4, background: "#1e3a8a" }}>
                          For Sale @ {askAda} ADA ({discountPct}% discount)
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>{id.slice(0, 18)}...</div>
                  </div>

                  {split && (
                    <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4 }}>
                      Buyout split: Seller {(Number(split.sellerNet) / 1e6).toFixed(2)} ADA | Protocol Fee {(Number(split.fee) / 1e6).toFixed(2)} ADA
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                    <button
                      style={{ ...btnStyle, padding: "6px 10px", fontSize: 12 }}
                      disabled={busy || !contract}
                      onClick={() => submitBuiltTx("Claim", () => contract!.claimStream({ streamUtxo: s.utxo }))}
                    >
                      Claim Accrued
                    </button>
                    {s.datum.revocable && (
                      <>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#059669" }}
                          disabled={busy || !contract}
                          onClick={() => submitBuiltTx("Confirm", () => contract!.confirmStream({ streamUtxo: s.utxo }))}
                        >
                          Confirm Irrevocable
                        </button>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#dc2626" }}
                          disabled={busy || !contract}
                          onClick={() => {
                            const ben = prompt("Beneficiary address for Fair Clawback payout:", address);
                            if (ben) submitBuiltTx("Revoke", () => contract!.revokeStream({ streamUtxo: s.utxo, beneficiaryAddress: ben }));
                          }}
                        >
                          Fair Revoke
                        </button>
                      </>
                    )}
                    {!s.datum.revocable && s.datum.buyoutAsk === null && (
                      <button
                        style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#7c3aed" }}
                        disabled={busy || !contract}
                        onClick={() => {
                          const ask = prompt("Ask price in ADA (min 5):", String(Math.max(5, Math.floor(totalAda * 0.9))));
                          if (ask) {
                            submitBuiltTx("List for Buyout", () =>
                              contract!.listForBuyout({
                                streamUtxo: s.utxo,
                                askLovelace: BigInt(Math.floor(Number(ask) * 1_000_000)),
                              }),
                            );
                          }
                        }}
                      >
                        List for Buyout
                      </button>
                    )}
                    {s.datum.buyoutAsk !== null && (
                      <>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#475569" }}
                          disabled={busy || !contract}
                          onClick={() => submitBuiltTx("Cancel Listing", () => contract!.cancelBuyout({ streamUtxo: s.utxo }))}
                        >
                          Cancel Listing
                        </button>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#059669" }}
                          disabled={busy || !contract}
                          onClick={() => {
                            const seller = prompt("Seller address:", address);
                            const collector = prompt("Fee collector address:", address);
                            if (seller && collector) {
                              submitBuiltTx("Buyout Stream", () =>
                                contract!.buyoutStream({
                                  streamUtxo: s.utxo,
                                  sellerAddress: seller,
                                  feeCollectorAddress: collector,
                                }),
                              );
                            }
                          }}
                        >
                          Buy Stream Now
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
