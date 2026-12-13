import { useCallback, useEffect, useMemo, useState } from "react";
import { BrowserWallet, deserializeAddress } from "@meshsdk/core";
import {
  computeBuyoutSplit,
  type DecodedStream,
  launchSettings,
  LiquiVestContract,
  PREPROD_DEFAULT_DEPLOYMENT,
  PREPROD_DEFAULT_TREASURY_STAKE_HASH,
  ProtocolSettings,
  type SettingsDeployment,
  type SettingsState,
} from "liquivest-off-chain";
import { createFrontendProvider } from "./provider.ts";
import { useI18n } from "./i18n.tsx";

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
  const { lang, setLang, t } = useI18n();
  const { provider, label: providerLabel, network, marketplaceApiUrl } = useMemo(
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
    return saved
      ? (JSON.parse(saved) as SettingsDeployment)
      : network === "preprod"
        ? PREPROD_DEFAULT_DEPLOYMENT
        : null;
  });
  const [settingsState, setSettingsState] = useState<SettingsState | null>(null);
  const [adminFeeBps, setAdminFeeBps] = useState("30");
  const [adminFeeCollector, setAdminFeeCollector] = useState("");
  const [adminMaxValidityMs, setAdminMaxValidityMs] = useState("600000");
  const [adminPaused, setAdminPaused] = useState(false);
  const [streams, setStreams] = useState<DecodedStream[]>([]);
  const [marketSource, setMarketSource] = useState<"api" | "stake" | "mixed">("stake");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [lookupStakeHash, setLookupStakeHash] = useState(() =>
    network === "preprod" ? PREPROD_DEFAULT_TREASURY_STAKE_HASH : "",
  );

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

  const readonlyWallet = useMemo(
    () =>
      ({
        getChangeAddress: async () => "",
        getUtxos: async () => [],
        getCollateral: async () => [],
      }) as unknown as BrowserWallet,
    [],
  );

  const contract = useMemo(() => {
    if (!deployment) return null;
    const w = wallet ?? readonlyWallet;
    const settings = new ProtocolSettings({
      provider,
      wallet: w,
      network,
      deployment,
    });
    return new LiquiVestContract({
      provider,
      network,
      wallet: w,
      settings: settings.ref,
    });
  }, [wallet, readonlyWallet, deployment, provider, network]);

  const settingsClient = useMemo(() => {
    if (!deployment) return null;
    return new ProtocolSettings({ provider, wallet: wallet ?? readonlyWallet, network, deployment });
  }, [wallet, readonlyWallet, deployment, provider, network]);

  function fmtAda(n: bigint) {
    return (Number(n) / 1_000_000).toFixed(2);
  }
  function fmtDate(ms: number) {
    return new Date(ms).toLocaleString();
  }
  function fmtRelative(ms: number, now = Date.now()) {
    const diff = ms - now;
    const abs = Math.abs(diff);
    const mins = Math.round(abs / 60000);
    const hrs = Math.floor(mins / 60);
    const days = Math.floor(hrs / 24);
    const label = days > 0 ? `${days}d ${hrs % 24}h` : hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
    return diff >= 0 ? `in ${label}` : `${label} ago`;
  }

  const refreshData = useCallback(async () => {
    if (!contract || !settingsClient) return;
    try {
      const s = await settingsClient.read();
      setSettingsState(s);
      setAdminFeeBps(String(s.current.buyoutFeeBps));
      setAdminFeeCollector(s.current.feeCollector);
      setAdminMaxValidityMs(String(s.current.maxValidityMs));
      setAdminPaused(s.current.paused);
    } catch {
      // Settings not yet indexed
    }
    try {
      const seen = new Set<string>();
      const merged: DecodedStream[] = [];
      let usedApi = false;

      // LV-NEXT-08 MVP: optional read-only indexer API for global marketplace discovery.
      // Expected: [{txHash, outputIndex}] or {items:[{txHash,outputIndex}]}
      if (marketplaceApiUrl) {
        try {
          const res = await fetch(`${marketplaceApiUrl}/listings?status=listed`);
          if (res.ok) {
            const data = await res.json();
            const rows: Array<{ txHash?: string; outputIndex?: number | string }> = Array.isArray(data)
              ? data
              : Array.isArray((data as { items?: unknown[] })?.items)
                ? ((data as { items: Array<{ txHash?: string; outputIndex?: number | string }> }).items)
                : [];
            for (const r of rows.slice(0, 100)) {
              if (!r?.txHash) continue;
              const idx = Number(r.outputIndex);
              if (!Number.isFinite(idx) || idx < 0) continue;
              try {
                const utxos = await (provider as unknown as { fetchUTxOs: (hash: string) => Promise<DecodedStream["utxo"][]> }).fetchUTxOs(r.txHash);
                const utxo = utxos.find((u) => u.input.txHash === r.txHash && u.input.outputIndex === idx);
                if (!utxo?.output?.plutusData) continue;
                const item = contract.decodeStreamUtxo(utxo);
                const key = `${item.utxo.input.txHash}#${item.utxo.input.outputIndex}`;
                if (!seen.has(key)) { seen.add(key); merged.push(item); usedApi = true; }
              } catch {
                // ignore bad/foreign row
              }
            }
          }
        } catch {
          // fallback to stake-based discovery
        }
      }

      const extraStake = lookupStakeHash.trim().toLowerCase();
      const stakeHashes = [stakeHash, extraStake].filter(
        (v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i,
      );
      const baseStreams = await contract.fetchStreams();
      const stakedLists = await Promise.all(
        stakeHashes.map((sh) => contract.fetchStreams(sh)),
      );
      for (const item of [...stakedLists.flat(), ...baseStreams]) {
        const key = `${item.utxo.input.txHash}#${item.utxo.input.outputIndex}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(item);
        }
      }

      if (marketplaceApiUrl && usedApi) {
        const stakeDiscoveredCount = [...stakedLists.flat(), ...baseStreams].length;
        setMarketSource(stakeDiscoveredCount > 0 ? "mixed" : "api");
      } else {
        setMarketSource("stake");
      }
      setStreams(merged);
    } catch {
      // Ignore transient fetch errors
    }
  }, [contract, settingsClient, stakeHash, lookupStakeHash, marketplaceApiUrl, provider]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  async function connectWallet() {
    setBusy(true);
    setStatusMsg(t.connectingWallet);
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
      setStatusMsg(netId === 0 ? t.connected(selectedWallet) : t.walletNotPreprod);
    } catch (e) {
      setStatusMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function friendlyError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/lovelace are missing|no UTxOs are given for the payer/i.test(msg)) {
      return t.missingGas;
    }
    return msg;
  }

  async function submitBuiltTx(
    label: string,
    buildFn: () => Promise<{ sign: () => Promise<unknown>; submit: () => Promise<unknown>; txHash: string }>,
  ) {
    setBusy(true);
    setStatusMsg(t.buildingTx(label));
    try {
      const built = await buildFn();
      setStatusMsg(t.awaitingSignature(label));
      await built.sign();
      await built.submit();
      const txHash = built.txHash;
      setLastTxHash(txHash);
      setStatusMsg(t.submitted(label, txHash));
      setTimeout(refreshData, 4000);
    } catch (e) {
      setStatusMsg(t.txFailed(label, friendlyError(e)));
    } finally {
      setBusy(false);
    }
  }

  async function handleInitSettings() {
    if (!wallet) return;
    setBusy(true);
    setStatusMsg(t.launchingSettings);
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
      setStatusMsg(t.settingsLaunched(txHash));
    } catch (e) {
      setStatusMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePause() {
    if (!settingsClient || !settingsState) return;
    const nextPaused = !settingsState.paused;
    await submitBuiltTx(nextPaused ? t.actionProposePause : t.actionProposeUnpause, async () => {
      const { built } = await settingsClient.proposePaused(nextPaused);
      return built;
    });
  }

  async function handleApplySettings() {
    if (!settingsClient) return;
    await submitBuiltTx(t.actionApplySettings, () => settingsClient.apply());
  }

  function normalizeCollectorInput(v: string): string | null {
    const raw = v.trim();
    if (/^[0-9a-fA-F]{56}$/.test(raw)) return raw.toLowerCase();
    try {
      const info = deserializeAddress(raw);
      if (info.pubKeyHash && /^[0-9a-fA-F]{56}$/.test(info.pubKeyHash)) return info.pubKeyHash.toLowerCase();
      return null;
    } catch {
      return null;
    }
  }

  async function handleProposeSettings() {
    if (!settingsClient || !settingsState) return;
    const bps = Number(adminFeeBps);
    if (!Number.isInteger(bps) || bps < 0 || bps > 500) {
      setStatusMsg(t.txFailed(t.adminPropose, t.adminBadBps));
      return;
    }
    const feeCollector = normalizeCollectorInput(adminFeeCollector);
    if (!feeCollector) {
      setStatusMsg(t.txFailed(t.adminPropose, t.adminBadCollector));
      return;
    }
    const maxValidityMs = Number(adminMaxValidityMs);
    if (!Number.isInteger(maxValidityMs) || maxValidityMs <= 0) {
      setStatusMsg(t.txFailed(t.adminPropose, t.adminBadMaxValidity));
      return;
    }
    const next = { paused: adminPaused, buyoutFeeBps: bps, feeCollector, maxValidityMs };
    const cur = settingsState.current;
    const unchanged = next.paused===cur.paused && next.buyoutFeeBps===cur.buyoutFeeBps && next.feeCollector===cur.feeCollector && next.maxValidityMs===cur.maxValidityMs;
    if (unchanged) {
      setStatusMsg(t.txFailed(t.adminPropose, "No changes"));
      return;
    }
    const diff = `paused: ${cur.paused} -> ${next.paused}\nfeeBps: ${cur.buyoutFeeBps} -> ${next.buyoutFeeBps}\nfeeCollector: ${cur.feeCollector} -> ${next.feeCollector}\nmaxValidityMs: ${cur.maxValidityMs} -> ${next.maxValidityMs}`;
    const ok = confirm(`${t.adminPropose}\n\n${diff}`);
    if (!ok) return;
    await submitBuiltTx(t.adminPropose, async () => (await settingsClient.proposeParams(next)).built);
  }

  function vestedAmount(total: bigint, start: number, end: number, now: number): bigint {
    if (now <= start) return 0n;
    if (now >= end) return total;
    const duration = BigInt(end - start);
    if (duration <= 0n) return total;
    const elapsed = BigInt(now - start);
    return (total * elapsed) / duration;
  }

  async function handleClaimStream(stream: DecodedStream) {
    if (!contract) return;
    const { datum, lovelace } = stream;
    const start = datum.schedule.startTime;
    const end = datum.schedule.endTime;
    const now = Date.now();
    const total = datum.schedule.vesting.find((a) => a.policyId === "" && a.assetName === "")?.total ?? lovelace;
    const claimable = vestedAmount(total, start, end, now > end ? end : now);
    const remaining = total - claimable;
    const totalAda = (Number(total) / 1_000_000).toFixed(2);
    const claimableAda = (Number(claimable) / 1_000_000).toFixed(2);
    const remainingAda = (Number(remaining) / 1_000_000).toFixed(2);
    const ok = window.confirm(
      t.actionClaim +
        ":\n" +
        t.claimableNow +
        ": " +
        claimableAda +
        " ADA\n" +
        t.remaining +
        ": " +
        remainingAda +
        " ADA\n" +
        t.total +
        ": " +
        totalAda +
        " ADA\n\n" +
        t.gasHint,
    );
    if (!ok) return;
    await submitBuiltTx(t.actionClaim, () => contract.claimStream({ streamUtxo: stream.utxo }));
  }

  async function handleBatchClaim(claimableStreams: DecodedStream[]) {
    if (!contract || claimableStreams.length === 0) return;
    await submitBuiltTx(`${t.claimAll} (${claimableStreams.length})`, () =>
      contract.claimStreams({ streamUtxos: claimableStreams.map((s) => s.utxo) }),
    );
  }

  async function handleCreateStream(e: React.FormEvent) {
    e.preventDefault();
    if (!contract) return;
    const beneficiaryAddress = benAddr.trim();
    if (!beneficiaryAddress) {
      setStatusMsg(t.txFailed(t.actionCreateStream, t.errBeneficiaryRequired));
      return;
    }
    const amountNum = Number(amountAda);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setStatusMsg(t.txFailed(t.actionCreateStream, t.errAmountPositive));
      return;
    }
    const amountLovelace = BigInt(Math.floor(amountNum * 1_000_000));
    if (amountLovelace < 2_000_000n) {
      setStatusMsg(t.txFailed(t.actionCreateStream, t.errAmountMinUtxo));
      return;
    }
    const durationNum = Number(durationMin);
    if (!Number.isFinite(durationNum) || durationNum <= 0) {
      setStatusMsg(t.txFailed(t.actionCreateStream, t.errDurationPositive));
      return;
    }
    const now = Date.now();
    const durationMs = Math.round(durationNum * 60_000);
    const end = now + durationMs;
    const recovery = end + 365 * 24 * 60 * 60 * 1000;
    if (!(now < end && end < recovery)) {
      setStatusMsg(t.txFailed(t.actionCreateStream, t.errInvalidSchedule));
      return;
    }
    await submitBuiltTx(t.actionCreateStream, () =>
      contract.createStream({
        beneficiaryAddress,
        amountLovelace,
        startTimeMs: now,
        endTimeMs: end,
        recoveryTimeMs: recovery,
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
            {t.provider}: <strong>{providerLabel}</strong> |{" "}
            {settingsState ? (
              <>
                {t.protocol}:{" "}
                <strong style={{ color: settingsState.paused ? "#f87171" : "#4ade80" }}>
                  {settingsState.paused ? t.paused : t.live}
                </strong>{" "}
                | {t.fee}: {(settingsState.current.buyoutFeeBps / 100).toFixed(2)}% (1.5 ADA min)
              </>
            ) : (
              t.settingsNotInitialized
            )}
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <select
            value={lang}
            onChange={(e) => setLang(e.target.value as "en" | "es")}
            style={{ ...inputStyle, width: 90 }}
            aria-label={t.language}
            title={t.language}
          >
            <option value="en">EN</option>
            <option value="es">ES</option>
          </select>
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
            {address ? `${address.slice(0, 12)}...${address.slice(-6)}` : t.connectWallet}
          </button>
          {wallet && !deployment && (
            <button style={{ ...btnStyle, background: "#059669" }} onClick={handleInitSettings} disabled={busy}>
              {t.initSettings}
            </button>
          )}
          {wallet && settingsState && (
            <>
              <button style={{ ...btnStyle, background: "#d97706" }} onClick={handleTogglePause} disabled={busy}>
                {settingsState.paused ? t.proposeUnpause : t.proposePause}
              </button>
              {settingsState.pending && (
                <button style={{ ...btnStyle, background: "#059669" }} onClick={handleApplySettings} disabled={busy}>
                  {t.applyPending}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!networkOk && (
        <div style={{ ...cardStyle, borderColor: "#ef4444", color: "#fca5a5" }}>
          {t.networkWarning}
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
              {t.viewOnCardanoscan}
            </a>
          )}
        </div>
      )}

      {/* Settings Governance (Admin) */}
      {deployment && settingsState && (
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>{t.adminTitle}</h2>
            <div style={{ fontSize: 12, color: "#94a3b8" }}>{t.adminOwner}: <code>{deployment.authKeyHash.slice(0, 12)}...</code></div>
          </div>
          {pkh && pkh !== deployment.authKeyHash && (
            <div style={{ marginTop: 8, fontSize: 12, color: "#fca5a5" }}>{t.adminNotOwner}</div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginTop: 12 }}>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.adminFeeBps}
              <input style={inputStyle} type="number" min="0" max="500" value={adminFeeBps} onChange={(e) => setAdminFeeBps(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.adminFeeCollector}
              <input style={inputStyle} value={adminFeeCollector} onChange={(e) => setAdminFeeCollector(e.target.value)} placeholder="key hash or addr..." />
            </label>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.adminMaxValidityMs}
              <input style={inputStyle} type="number" min="1" value={adminMaxValidityMs} onChange={(e) => setAdminMaxValidityMs(e.target.value)} />
            </label>
            <label style={{ fontSize: 13, display: "flex", gap: 8, alignItems: "center", marginTop: 18 }}>
              <input type="checkbox" checked={adminPaused} onChange={(e) => setAdminPaused(e.target.checked)} /> {t.paused}
            </label>
          </div>
          <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap", alignItems: "center" }}>
            <button style={btnStyle} disabled={busy || !settingsClient || (pkh !== deployment.authKeyHash)} onClick={() => void handleProposeSettings()}>{t.adminPropose}</button>
            {settingsState.pending && (
              <button style={{ ...btnStyle, background: "#059669" }} disabled={busy || !settingsClient || (pkh !== deployment.authKeyHash)} onClick={() => void handleApplySettings()}>{t.adminApply}</button>
            )}
            <div style={{ fontSize: 12, color: "#94a3b8" }}>
              {settingsState.pending ? (
                <>
                  <strong>{t.adminPending}:</strong> fee={settingsState.pending.params.buyoutFeeBps}bps, paused={String(settingsState.pending.params.paused)}, max={settingsState.pending.params.maxValidityMs}ms, {t.adminApplyAfter} {fmtDate(settingsState.pending.applyAfter)} ({fmtRelative(settingsState.pending.applyAfter, nowMs)})
                </>
              ) : t.adminNoPending}
            </div>
          </div>
        </div>
      )}

      {/* Create Stream Form */}
      <form onSubmit={handleCreateStream} style={cardStyle}>
        <h2 style={{ marginTop: 0, fontSize: 17 }}>{t.createVestingStream}</h2>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 12 }}>
          <div>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.beneficiaryAddress}</label>
            <input
              style={inputStyle}
              placeholder="addr_test1..."
              value={benAddr}
              onChange={(e) => setBenAddr(e.target.value)}
              required
            />
          </div>
          <div>
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.amountAda}</label>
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
            <label style={{ fontSize: 12, color: "#94a3b8" }}>{t.durationMin}</label>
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
            {t.revocableEscrow}
          </label>
          <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={preserveStake} onChange={(e) => setPreserveStake(e.target.checked)} />
            {t.preserveStake}
          </label>
          <button type="submit" style={btnStyle} disabled={!contract || busy}>
            {t.createStream}
          </button>
        </div>
      </form>

      {/* Streams Table + Factoring Market */}
      <div style={cardStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 12, flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>{t.marketTitle}</h2>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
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
                {f === "all" ? t.all : f === "payer" ? t.asPayer : f === "beneficiary" ? t.asBeneficiary : t.listedForBuyout}
              </button>
            ))}
            <button onClick={refreshData} style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#334155" }}>
              {t.refresh}
            </button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
          <input
            style={{ ...inputStyle, flex: "1 1 320px", minWidth: 260 }}
            placeholder={t.extraStakePlaceholder}
            value={lookupStakeHash}
            onChange={(e) => setLookupStakeHash(e.target.value)}
          />
          <button
            style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#475569" }}
            onClick={() => setLookupStakeHash(stakeHash ?? "")}
            disabled={!stakeHash}
          >
            {t.useConnectedStakeHash}
          </button>
        </div>

        {streams.length > 0 && (() => {
          const tvlLovelace = streams.reduce((acc, s) => acc + s.lovelace, 0n);
          const listed = streams.filter((s) => s.datum.buyoutAsk !== null);
          const vestedLovelace = streams.reduce((acc, s) => {
            const total =
              s.datum.schedule.vesting.find((a) => a.policyId === "" && a.assetName === "")?.total ??
              s.lovelace;
            return (
              acc +
              vestedAmount(
                total,
                s.datum.schedule.startTime,
                s.datum.schedule.endTime,
                nowMs > s.datum.schedule.endTime ? s.datum.schedule.endTime : nowMs,
              )
            );
          }, 0n);
          const cardStyle: React.CSSProperties = {
            background: "#0f172a",
            border: "1px solid #1e293b",
            borderRadius: 8,
            padding: "10px 12px",
          };
          return (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 14 }}>
              <div style={cardStyle}>
                <div style={{ fontSize: 11, color: "#94a3b8" }}>{t.metricsTvl}</div>
                <div style={{ fontSize: 18, fontWeight: 700 }}>{(Number(tvlLovelace) / 1_000_000).toFixed(2)} ADA</div>
              </div>
              <div style={cardStyle}>
                <div style={{ fontSize: 11, color: "#94a3b8" }}>{t.metricsActive}</div>
                <div style={{ fontSize: 18, fontWeight: 700 }}>{streams.length}</div>
              </div>
              <div style={cardStyle}>
                <div style={{ fontSize: 11, color: "#94a3b8" }}>{t.metricsListed}</div>
                <div style={{ fontSize: 18, fontWeight: 700 }}>{listed.length}</div>
              </div>
              <div style={cardStyle}>
                <div style={{ fontSize: 11, color: "#94a3b8" }}>{t.metricsVested}</div>
                <div style={{ fontSize: 18, fontWeight: 700 }}>{(Number(vestedLovelace) / 1_000_000).toFixed(2)} ADA</div>
              </div>
            </div>
          );
        })()}

        {(() => {
          const claimableStreams = filteredStreams.filter(
            (s) =>
              s.datum.schedule.beneficiary.kind === "key" &&
              (!s.datum.buyoutAsk || nowMs >= s.datum.schedule.endTime),
          );
          if (claimableStreams.length < 2) return null;
          return (
            <div style={{ marginBottom: 10 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBatchClaim(claimableStreams)}
                style={{ background: "#0f766e", color: "white", border: "none", borderRadius: 6, padding: "6px 12px", cursor: "pointer", fontWeight: 600 }}
              >
                {t.claimAll} ({claimableStreams.length})
              </button>
            </div>
          );
        })()}

        {filteredStreams.length === 0 ? (
          <div style={{ color: "#94a3b8", fontSize: 14 }}>
            {contract ? t.noStreams : t.connectToView}
          </div>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {filteredStreams.map((s) => {
              const id = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
              const totalAda = Number(s.lovelace) / 1_000_000;
              const { startTime, endTime, recoveryTime } = s.datum.schedule;
              const pct = Math.max(0, Math.min(100, ((nowMs - startTime) / (endTime - startTime)) * 100));
              const askAda = s.datum.buyoutAsk ? Number(s.datum.buyoutAsk) / 1_000_000 : null;
              const discountPct = askAda ? (((totalAda - askAda) / totalAda) * 100).toFixed(1) : null;
              const split = s.datum.buyoutAsk && settingsState
                ? computeBuyoutSplit(s.datum.buyoutAsk, settingsState.current.buyoutFeeBps)
                : null;
              const isListed = s.datum.buyoutAsk !== null;
              const listingExpired = isListed && s.datum.buyoutDeadline !== null && nowMs > s.datum.buyoutDeadline;
              const fullyVested = nowMs >= endTime;
              const recoverable = nowMs > recoveryTime;
              const paused = settingsState?.current.paused ?? false;
              const canClaimNow = !isListed || fullyVested;
              const claimReason = !canClaimNow ? t.reasonListedNotEnded : undefined;
              const canList = !s.datum.revocable && !isListed && !paused;
              const listReason = paused ? t.reasonPaused : undefined;
              const canBuyout = isListed && !listingExpired && !paused;
              const buyoutReason = paused ? t.reasonPaused : listingExpired ? t.reasonListingExpired : undefined;
              const canCancel = recoverable;
              const cancelReason = !recoverable ? t.reasonNotRecoverable : undefined;

              const badge = (label: string, bg: string) => (
                <span style={{ fontSize: 12, marginLeft: 6, padding: "2px 6px", borderRadius: 4, background: bg }}>{label}</span>
              );

              return (
                <div key={id} style={{ background: "#0b1020", border: "1px solid #1e293b", borderRadius: 8, padding: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{totalAda.toFixed(2)} ADA</strong>{" "}
                      <span style={{ fontSize: 12, color: "#94a3b8" }}>({pct.toFixed(0)}% {t.vested})</span>{" "}
                      <span style={{ fontSize: 12, padding: "2px 6px", borderRadius: 4, background: s.datum.revocable ? "#78350f" : "#14532d" }}>
                        {s.datum.revocable ? t.revocable : t.confirmed}
                      </span>
                      {badge(fullyVested ? t.statusFullyVested : t.statusActive, fullyVested ? "#166534" : "#1e40af")}
                      {isListed && badge(listingExpired ? t.statusExpiredListing : t.statusListed, listingExpired ? "#7f1d1d" : "#1e3a8a")}
                      {recoverable && badge(t.statusRecoverable, "#92400e")}
                      {paused && (isListed || (!s.datum.revocable && !isListed)) && badge(t.statusPausedBlocked, "#6b21a8")}
                      {askAda !== null && (
                        <span style={{ fontSize: 12, marginLeft: 6, padding: "2px 6px", borderRadius: 4, background: "#1e3a8a" }}>
                          {t.forSale(String(askAda), discountPct ?? "0.0")}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>{id.slice(0, 18)}...</div>
                  </div>

                  <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 6, display: "grid", gap: 2 }}>
                    <div>{t.starts}: <span style={{ color: "#cbd5e1" }}>{fmtDate(startTime)}</span> <span style={{ color: "#64748b" }}>({fmtRelative(startTime, nowMs)})</span></div>
                    <div>{t.ends}: <span style={{ color: "#cbd5e1" }}>{fmtDate(endTime)}</span> <span style={{ color: "#64748b" }}>({fmtRelative(endTime, nowMs)})</span></div>
                    <div>{t.recovery}: <span style={{ color: "#cbd5e1" }}>{fmtDate(recoveryTime)}</span> <span style={{ color: "#64748b" }}>({fmtRelative(recoveryTime, nowMs)})</span></div>
                    <div>{t.deadline}: <span style={{ color: "#cbd5e1" }}>{s.datum.buyoutDeadline ? fmtDate(s.datum.buyoutDeadline) : t.noDeadline}</span>{s.datum.buyoutDeadline ? <span style={{ color: listingExpired ? "#fca5a5" : "#64748b" }}> ({fmtRelative(s.datum.buyoutDeadline, nowMs)})</span> : null}</div>
                  </div>

                  {(() => {
                    const total = s.datum.schedule.vesting.find((a) => a.policyId === "" && a.assetName === "")?.total ?? s.lovelace;
                    const claimable = vestedAmount(total, s.datum.schedule.startTime, s.datum.schedule.endTime, nowMs > s.datum.schedule.endTime ? s.datum.schedule.endTime : nowMs);
                    const remaining = total - claimable;
                    return (
                      <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 6, display: "flex", gap: 12, flexWrap: "wrap" }}>
                        <span>{t.claimableNow}: <strong style={{ color: "#e5e7eb" }}>{fmtAda(claimable)} ADA</strong></span>
                        <span>{t.remaining}: <strong style={{ color: "#e5e7eb" }}>{fmtAda(remaining)} ADA</strong></span>
                      </div>
                    );
                  })()}

                  {split && (
                    <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4 }}>
                      {t.buyoutSplit(fmtAda(split.sellerNet), fmtAda(split.fee))}
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                    <button
                      style={{ ...btnStyle, padding: "6px 10px", fontSize: 12 }}
                      disabled={busy || !contract || !canClaimNow}
                      title={claimReason}
                      onClick={() => void handleClaimStream(s)}
                    >
                      {t.claimAccrued}
                    </button>
                    {s.datum.revocable && (
                      <>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#059669" }}
                          disabled={busy || !contract}
                          onClick={() => submitBuiltTx(t.actionConfirm, () => contract!.confirmStream({ streamUtxo: s.utxo }))}
                        >
                          {t.confirmIrrevocable}
                        </button>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#dc2626" }}
                          disabled={busy || !contract}
                          onClick={() => {
                            const ben = prompt(t.promptBeneficiaryClawback, address);
                            if (ben) submitBuiltTx(t.actionRevoke, () => contract!.revokeStream({ streamUtxo: s.utxo, beneficiaryAddress: ben }));
                          }}
                        >
                          {t.fairRevoke}
                        </button>
                      </>
                    )}
                    {!s.datum.revocable && s.datum.buyoutAsk === null && (
                      <button
                        style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#7c3aed" }}
                        disabled={busy || !contract || !canList}
                        title={listReason}
                        onClick={() => {
                          const ask = prompt(t.promptAskPrice, String(Math.max(5, Math.floor(totalAda * 0.9))));
                          if (!ask) return;
                          const askNum = Number(ask);
                          if (!Number.isFinite(askNum) || askNum < 5) {
                            setStatusMsg(t.txFailed(t.actionListBuyout, t.reasonAskMin));
                            return;
                          }
                          const askLovelace = BigInt(Math.floor(askNum * 1_000_000));
                          const bps = settingsState?.current.buyoutFeeBps ?? 30;
                          const splitPreview = computeBuyoutSplit(askLovelace, bps);
                          if (splitPreview.sellerNet < 2_000_000n) {
                            setStatusMsg(t.txFailed(t.actionListBuyout, t.reasonSellerNetMin));
                            return;
                          }
                          const hours = prompt(t.promptDeadlineHours, "");
                          let deadline: number | undefined;
                          if (hours && hours.trim() !== "") {
                            const h = Number(hours);
                            if (!Number.isFinite(h) || h <= 0) {
                              setStatusMsg(t.txFailed(t.actionListBuyout, t.reasonDeadlineFuture));
                              return;
                            }
                            deadline = Date.now() + Math.floor(h * 3_600_000);
                          }
                          const ok = confirm(
                            `${t.actionImpact}: ${t.actionListBuyout}\n\n` +
                            `Ask: ${fmtAda(askLovelace)} ADA\n` +
                            `Seller net: ${fmtAda(splitPreview.sellerNet)} ADA\n` +
                            `Fee: ${fmtAda(splitPreview.fee)} ADA\n` +
                            `${t.deadline}: ${deadline ? fmtDate(deadline) : t.noDeadline}`
                          );
                          if (!ok) return;
                          submitBuiltTx(t.actionListBuyout, () =>
                            contract!.listForBuyout({ streamUtxo: s.utxo, askLovelace, deadline }),
                          );
                        }}
                      >
                        {t.listForBuyout}
                      </button>
                    )}
                    {nowMs < s.datum.schedule.startTime && s.datum.buyoutAsk === null && (
                      <button
                        style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#d97706" }}
                        disabled={busy || !contract}
                        onClick={() => {
                          const ada = prompt(t.promptTopUpAda, "10");
                          const lovelace = ada ? BigInt(Math.floor(Number(ada) * 1_000_000)) : 0n;
                          if (lovelace <= 0n) return;
                          submitBuiltTx(t.actionTopUp, () =>
                            contract!.topUp({ streamUtxo: s.utxo, addedLovelace: lovelace }),
                          );
                        }}
                      >
                        {t.topUp}
                      </button>
                    )}
                    {Date.now() > s.datum.schedule.recoveryTime && (
                      <button
                        style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#b91c1c" }}
                        disabled={busy || !contract || !canCancel}
                        title={cancelReason}
                        onClick={() => {
                          const ben = prompt(t.promptBeneficiaryClawback, address);
                          if (ben) submitBuiltTx(t.actionCancelStream, () => contract!.cancelStream({ streamUtxo: s.utxo, beneficiaryAddress: ben }));
                        }}
                      >
                        {t.cancelAfterRecovery}
                      </button>
                    )}
                    {s.datum.buyoutAsk === null && (
                      <button
                        style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#0ea5e9" }}
                        disabled={busy || !contract}
                        onClick={() => {
                          const to = prompt(t.promptNewBeneficiary, "");
                          if (!to) return;
                          let hash: string | undefined;
                          try {
                            hash = deserializeAddress(to.trim()).pubKeyHash;
                          } catch {
                            hash = undefined;
                          }
                          if (!hash) {
                            alert(t.invalidAddress);
                            return;
                          }
                          submitBuiltTx(t.actionTransfer, () =>
                            contract!.transferBeneficiary({
                              streamUtxo: s.utxo,
                              newBeneficiary: { kind: "key", hash: hash! },
                            }),
                          );
                        }}
                      >
                        {t.transferBeneficiary}
                      </button>
                    )}
                    {s.datum.buyoutAsk !== null && (
                      <>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#475569" }}
                          disabled={busy || !contract}
                          onClick={() => submitBuiltTx(t.actionCancelListing, () => contract!.cancelBuyout({ streamUtxo: s.utxo }))}
                        >
                          {t.cancelListing}
                        </button>
                        <button
                          style={{ ...btnStyle, padding: "6px 10px", fontSize: 12, background: "#059669" }}
                          disabled={busy || !contract || !canBuyout}
                          title={buyoutReason}
                          onClick={async () => {
                            try {
                              const sellerAddress = contract!.resolveSellerAddress(s.datum);
                              const feeCollectorAddress = (await contract!.resolveFeeCollectorAddress()).address;
                              const bps = settingsState?.current.buyoutFeeBps ?? 30;
                              const split = computeBuyoutSplit(s.datum.buyoutAsk!, bps);
                              const ok = confirm(
                                `${t.actionImpact}: ${t.actionBuyout}\n\n` +
                                `Ask: ${fmtAda(s.datum.buyoutAsk!)} ADA\n` +
                                `Seller receives: ${fmtAda(split.sellerNet)} ADA\n` +
                                `Protocol fee: ${fmtAda(split.fee)} ADA\n` +
                                `Seller: ${sellerAddress}\n` +
                                `Fee collector: ${feeCollectorAddress}\n` +
                                `${t.deadline}: ${s.datum.buyoutDeadline ? fmtDate(s.datum.buyoutDeadline) : t.noDeadline}`
                              );
                              if (!ok) return;
                              submitBuiltTx(t.actionBuyout, () =>
                                contract!.buyoutStream({
                                  streamUtxo: s.utxo,
                                  sellerAddress,
                                  feeCollectorAddress,
                                }),
                              );
                            } catch (e) {
                              setStatusMsg(t.txFailed(t.actionBuyout, e instanceof Error ? e.message : String(e)));
                            }
                          }}
                        >
                          {t.buyStreamNow}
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
