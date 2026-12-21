import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserWallet, type BuiltTx, deserializeAddress } from "@meshsdk/core";
import {
  type DecodedStream,
  LiquiVestContract,
  PREPROD_DEFAULT_DEPLOYMENT,
  ProtocolSettings,
  type SettingsDeployment,
  type SettingsState,
} from "liquivest-off-chain";
import {
  createBackendProvider,
  fetchBackendStreams,
  type ProviderInfo,
} from "./provider.ts";
import {
  fetchBackendConfig,
  isDemoSandboxEnabled,
  type BackendConfig,
} from "./demo.ts";
import { wrapWalletLiveUtxos } from "./live-utxos.ts";
import { useI18n } from "./i18n.tsx";
import {
  calcImpliedYield,
  cardanoscanBase,
  fmtAda,
  hexToAscii,
  shortHash,
} from "./utils.ts";
import { StreamsTab } from "./components/StreamsTab.tsx";
import { FactoringMarketTab } from "./components/FactoringMarketTab.tsx";
import {
  CreateStreamTab,
  type WalletAssetOption,
} from "./components/CreateStreamTab.tsx";
import { SmartWalletTab } from "./components/SmartWalletTab.tsx";
import { GovernanceTab } from "./components/GovernanceTab.tsx";
import { TrySandboxTab } from "./components/TrySandboxTab.tsx";

type TabId = "streams" | "market" | "create" | "vault" | "governance" | "try";
type SelectedNetwork = "preprod" | "mainnet";

function initialNetwork(): SelectedNetwork {
  const env = import.meta.env as Record<string, string | undefined>;
  return env.VITE_CARDANO_NETWORK === "mainnet" ? "mainnet" : "preprod";
}

function loadDeployment(network: SelectedNetwork): SettingsDeployment | null {
  const key = `liquivest_settings_deployment_${network}`;
  try {
    const saved = localStorage.getItem(key);
    if (saved) return JSON.parse(saved) as SettingsDeployment;
  } catch {
    // Ignore malformed local storage and fall back to the default deployment.
  }
  return network === "preprod" ? PREPROD_DEFAULT_DEPLOYMENT : null;
}

function initialTabFromHash(): TabId {
  if (typeof window !== "undefined") {
    const h = window.location.hash.replace(/^#/, "").toLowerCase();
    if (h === "market") return "market";
    if (h === "create") return "create";
    if (h === "vault") return "vault";
    if (h === "governance") return "governance";
    if (h === "try") return "try";
  }
  return "streams";
}

export default function App() {
  const { lang, setLang, t } = useI18n();
  const tr = (en: string, es: string) => (lang === "es" ? es : en);

  // LV-17: explicit network selector. Mainnet = networkId 1, Preprod = 0.
  const [network, setNetwork] = useState<SelectedNetwork>(initialNetwork);
  const expectedNetworkId = network === "mainnet" ? 1 : 0;
  const [providerInfo, setProviderInfo] = useState<ProviderInfo | null>(null);
  const provider = providerInfo?.provider ?? null;
  const providerLabel = providerInfo?.label ?? `${network} (connecting...)`;

  useEffect(() => {
    let cancelled = false;
    setProviderInfo(null);
    createBackendProvider(network)
      .then((info) => {
        if (!cancelled) setProviderInfo(info);
      })
      .catch((err) => {
        if (cancelled) return;
        setStatusKind("error");
        setStatusMsg(
          tr(
            `Backend provider unavailable on ${network}: ${err instanceof Error ? err.message : String(err)}`,
            `Proveedor del backend no disponible en ${network}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [network]);

  const [backendConfig, setBackendConfig] = useState<BackendConfig | null>(null);
  const demoEnabled = isDemoSandboxEnabled(network, backendConfig);

  useEffect(() => {
    let cancelled = false;
    fetchBackendConfig()
      .then((cfg) => {
        if (!cancelled) setBackendConfig(cfg);
      })
      .catch(() => {
        if (!cancelled) setBackendConfig({ networks: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [network]);

  const [activeTab, setActiveTab] = useState<TabId>(initialTabFromHash);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (activeTab === "try" && !demoEnabled) {
      setActiveTab("streams");
    }
  }, [activeTab, demoEnabled]);

  // Wallet state
  const [walletNames, setWalletNames] = useState<string[]>([]);
  const [selectedWallet, setSelectedWallet] = useState("eternl");
  const [rawWallet, setRawWallet] = useState<BrowserWallet | null>(null);
  const wallet = useMemo(
    () =>
      rawWallet && provider
        ? wrapWalletLiveUtxos(rawWallet, { provider })
        : rawWallet,
    [rawWallet, provider],
  );
  const [walletNetworkOk, setWalletNetworkOk] = useState(true);
  const [address, setAddress] = useState("");
  const [pkh, setPkh] = useState("");
  const [stakeHash, setStakeHash] = useState("");
  const [walletAssets, setWalletAssets] = useState<WalletAssetOption[]>([]);

  useEffect(() => {
    if (!rawWallet) {
      setWalletNetworkOk(true);
      return;
    }
    let cancelled = false;
    rawWallet
      .getNetworkId()
      .then((id) => {
        if (!cancelled) setWalletNetworkOk(id === expectedNetworkId);
      })
      .catch(() => {
        if (!cancelled) setWalletNetworkOk(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rawWallet, expectedNetworkId]);

  // Protocol state (scoped per network so Mainnet and Preprod never mix)
  const deploymentStorageKey = `liquivest_settings_deployment_${network}`;
  const [deployment, setDeployment] = useState<SettingsDeployment | null>(() =>
    loadDeployment(initialNetwork()),
  );
  const [settingsState, setSettingsState] = useState<SettingsState | null>(null);
  const [streams, setStreams] = useState<DecodedStream[]>([]);

  useEffect(() => {
    setDeployment(loadDeployment(network));
    setSettingsState(null);
    setStreams([]);
  }, [network]);

  // UI feedback
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [statusKind, setStatusKind] = useState<"info" | "success" | "error">("info");
  const [lastTxHash, setLastTxHash] = useState("");
  const [txConfirmState, setTxConfirmState] = useState<"idle" | "confirming" | "confirmed">("idle");
  const pollRunRef = useRef(0);

  useEffect(() => {
    return () => {
      pollRunRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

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
    if (!deployment || !provider) return null;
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
    if (!deployment || !provider) return null;
    return new ProtocolSettings({
      provider,
      wallet: wallet ?? readonlyWallet,
      network,
      deployment,
    });
  }, [wallet, readonlyWallet, deployment, provider, network]);

  const refreshWalletAssets = useCallback(async (bw: BrowserWallet | null) => {
    if (!bw) {
      setWalletAssets([]);
      return;
    }
    try {
      const utxos = await bw.getUtxos();
      const map = new Map<string, bigint>();
      for (const u of utxos) {
        for (const a of u.output.amount) {
          if (a.unit === "lovelace") continue;
          map.set(a.unit, (map.get(a.unit) ?? 0n) + BigInt(a.quantity));
        }
      }
      const list: WalletAssetOption[] = Array.from(map.entries()).map(([unit, qty]) => {
        const policyId = unit.slice(0, 56);
        const assetName = unit.slice(56);
        return {
          unit,
          policyId,
          assetName,
          label: hexToAscii(assetName) || shortHash(policyId, 6, 4),
          quantity: qty.toString(),
        };
      });
      setWalletAssets(list);
    } catch {
      setWalletAssets([]);
    }
  }, []);

  const refreshData = useCallback(async () => {
    if (!contract || !settingsClient) return;
    let providerErr: string | null = null;
    try {
      const s = await settingsClient.read();
      setSettingsState(s);
    } catch (e) {
      providerErr = e instanceof Error ? e.message : String(e);
    }
    try {
      const utxos = await fetchBackendStreams(network);
      const discovered: DecodedStream[] = [];
      for (const utxo of utxos) {
        if (!utxo.output.plutusData) continue;
        try {
          discovered.push(contract.decodeStreamUtxo(utxo));
        } catch {
          // Ignore non-stream UTxOs
        }
      }
      setStreams(discovered);
    } catch (e) {
      providerErr = e instanceof Error ? e.message : String(e);
    }
    if (providerErr) {
      setStatusKind("error");
      setStatusMsg(
        tr(
          `Chain provider error (${network}): ${providerErr}`,
          `Error del proveedor de cadena (${network}): ${providerErr}`,
        ),
      );
    }
    if (wallet) {
      refreshWalletAssets(wallet);
    }
  }, [contract, settingsClient, network, wallet, refreshWalletAssets]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  async function connectWallet() {
    setBusy(true);
    setStatusKind("info");
    setStatusMsg(tr(`Connecting ${selectedWallet}...`, `Conectando ${selectedWallet}...`));
    try {
      const bw = await BrowserWallet.enable(selectedWallet);
      const netId = await bw.getNetworkId();
      const ok = netId === expectedNetworkId;
      setWalletNetworkOk(ok);
      const addr = await bw.getChangeAddress();
      const info = deserializeAddress(addr);
      setRawWallet(bw);
      setAddress(addr);
      setPkh(info.pubKeyHash);
      setStakeHash(info.stakeCredentialHash);
      await refreshWalletAssets(provider ? wrapWalletLiveUtxos(bw, { provider }) : bw);
      const networkName = network === "mainnet" ? "Mainnet" : "Preprod Sandbox";
      setStatusKind(ok ? "success" : "error");
      setStatusMsg(
        ok
          ? tr(
              `Connected ${selectedWallet} on ${networkName}`,
              `Conectada ${selectedWallet} en ${networkName}`,
            )
          : tr(
              `Wallet network mismatch: switch ${selectedWallet} to ${networkName} (networkId ${expectedNetworkId}).`,
              `Red incorrecta: cambiá ${selectedWallet} a ${networkName} (networkId ${expectedNetworkId}).`,
            ),
      );
    } catch (e) {
      setStatusKind("error");
      setStatusMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function disconnectWallet() {
    setRawWallet(null);
    setAddress("");
    setPkh("");
    setStakeHash("");
    setWalletNetworkOk(true);
    setWalletAssets([]);
    setStatusKind("info");
    setStatusMsg(tr("Wallet disconnected.", "Wallet desconectada."));
  }

  function switchNetwork(next: SelectedNetwork) {
    if (next === network) return;
    setNetwork(next);
    setLastTxHash("");
    setTxConfirmState("idle");
    setStatusKind("info");
    setStatusMsg(
      next === "mainnet"
        ? tr("Switched to Mainnet — real funds.", "Cambiado a Mainnet — fondos reales.")
        : tr(
            "Switched to Preprod Sandbox — test ADA only.",
            "Cambiado a Preprod Sandbox — solo ADA de prueba.",
          ),
    );
  }

  function friendlyError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/user declined|declined to sign|rejected|cancel/i.test(msg)) {
      return tr(
        "Transaction signing was cancelled in the wallet.",
        "La firma de la transacción fue cancelada en la wallet.",
      );
    }
    if (/collateral|no pure ada|set collateral/i.test(msg)) {
      return tr(
        "Collateral UTxO missing. Enable/set a pure 5 tADA collateral UTxO in your CIP-30 wallet (Eternl/Lace) and retry.",
        "Falta el UTxO de colateral. Configurá un UTxO puro de 5 tADA como colateral en tu wallet CIP-30 (Eternl/Lace) y volvé a intentar.",
      );
    }
    if (/lovelace are missing|no UTxOs are given for the payer|insufficient.*(funds|ada|lovelace)|not enough.*ada/i.test(msg)) {
      return t.missingGas;
    }
    if (/BadInputsUTxO|InputSetEmptyUTxO|UTxO.*not found|already spent/i.test(msg)) {
      return tr(
        "This stream UTxO was just spent or is pending confirmation. Wait a few seconds and click Refresh Chain.",
        "Este UTxO del stream acaba de gastarse o está pendiente de confirmación. Esperá unos segundos y presioná Actualizar.",
      );
    }
    if (/OutsideValidityIntervalUTxO/i.test(msg)) {
      return tr(
        "Transaction validity window expired before inclusion. Please retry.",
        "La ventana de validez de la transacción venció antes de confirmarse. Volvé a intentar.",
      );
    }
    return msg;
  }

  const pollTxConfirmation = useCallback(
    async (txHash: string, label: string) => {
      const runId = ++pollRunRef.current;
      setTxConfirmState("confirming");
      const maxAttempts = 40;
      const intervalMs = 3000;
      const fetcher = provider as unknown as {
        fetchTxInfo?: (hash: string) => Promise<unknown>;
      };

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await new Promise((r) => setTimeout(r, intervalMs));
        if (pollRunRef.current !== runId) return;
        try {
          if (typeof fetcher.fetchTxInfo === "function") {
            const info = await fetcher.fetchTxInfo(txHash);
            if (info) {
              if (pollRunRef.current !== runId) return;
              setTxConfirmState("confirmed");
              setStatusKind("success");
              setStatusMsg(
                `${label}: ${t.confirmed} (${shortHash(txHash, 8, 6)})`,
              );
              await refreshData();
              // Second delayed refresh so Eternl/Lace UTxO caches catch up after block inclusion.
              setTimeout(() => {
                if (pollRunRef.current === runId) {
                  void refreshData();
                }
              }, 4000);
              return;
            }
          }
        } catch {
          // Not yet indexed in a block; keep polling.
        }
        if (attempt % 4 === 0) {
          await refreshData();
        }
      }

      if (pollRunRef.current === runId) {
        setTxConfirmState("idle");
        setStatusKind("info");
        setStatusMsg(
          `${label}: ${tr(
            "Still pending after 2 min — verify status on Cardanoscan and click Refresh Chain.",
            "Sigue pendiente tras 2 min — revisá el estado en Cardanoscan y presioná Actualizar.",
          )}`,
        );
        await refreshData();
      }
    },
    [provider, refreshData, t.confirmed],
  );

  async function executeTx(label: string, buildFn: () => Promise<unknown>) {
    if (!wallet || !rawWallet) {
      setStatusKind("error");
      setStatusMsg(tr("Connect a CIP-30 wallet first.", "Conectá una wallet CIP-30 primero."));
      return;
    }
    let netId: number;
    try {
      netId = await rawWallet.getNetworkId();
    } catch {
      netId = -1;
    }
    if (netId !== expectedNetworkId) {
      setWalletNetworkOk(false);
      setStatusKind("error");
      setStatusMsg(
        tr(
          `Wallet network mismatch. Switch your CIP-30 wallet to ${network} (networkId ${expectedNetworkId}).`,
          `Red incorrecta. Cambiá tu wallet CIP-30 a ${network} (networkId ${expectedNetworkId}).`,
        ),
      );
      return;
    }
    setWalletNetworkOk(true);
    if (txConfirmState === "confirming") {
      setStatusKind("info");
      setStatusMsg(
        tr(
          "Wait for the previous transaction to confirm on-chain before submitting another.",
          "Esperá a que la transacción anterior confirme on-chain antes de enviar otra.",
        ),
      );
      return;
    }
    setBusy(true);
    setTxConfirmState("idle");
    setStatusKind("info");
    setStatusMsg(`${label}: ${tr("building & signing...", "construyendo y firmando...")}`);
    try {
      const built = (await buildFn()) as BuiltTx | { tx: BuiltTx };
      const txObj =
        typeof built === "object" &&
        built !== null &&
        "tx" in built &&
        typeof (built as { tx: unknown }).tx === "object"
          ? (built as { tx: BuiltTx }).tx
          : (built as BuiltTx);
      const unsignedHex =
        typeof txObj === "string"
          ? txObj
          : (txObj as unknown as { tx?: string; cbor?: string; toCbor?: () => string }).tx ??
            (txObj as unknown as { cbor?: string }).cbor ??
            (txObj as unknown as { toCbor: () => string }).toCbor();
      const signed = await wallet.signTx(unsignedHex, true);
      const txHash = await wallet.submitTx(signed);
      setLastTxHash(txHash);
      setStatusKind("info");
      setStatusMsg(
        `${label}: ${tr("submitted — waiting for on-chain confirmation...", "enviada — esperando confirmación on-chain...")}`,
      );
      void pollTxConfirmation(txHash, label);
    } catch (e) {
      setStatusKind("error");
      setStatusMsg(`${label}: ${friendlyError(e)}`);
    } finally {
      setBusy(false);
    }
  }

  // Global KPI computations
  const kpis = useMemo(() => {
    let totalTvlLov = 0n;
    let listedVolumeLov = 0n;
    let listedCount = 0;
    let bestApr = 0;

    for (const s of streams) {
      totalTvlLov += s.lovelace;
      if (s.datum.buyout !== null) {
        listedCount += 1;
        listedVolumeLov += s.lovelace;
        if (s.datum.buyout.askPolicy === "" && s.datum.buyout.askName === "") {
          const y = calcImpliedYield({
            remainingLovelace: s.lovelace,
            askLovelace: s.datum.buyout.askAmount,
            endTimeMs: s.datum.schedule.endTime,
            nowMs,
          });
          if (y.impliedAprPct > bestApr) bestApr = y.impliedAprPct;
        }
      }
    }
    return { totalTvlLov, listedVolumeLov, listedCount, bestApr };
  }, [streams, nowMs]);

  const buyoutFeeBps = settingsState?.current.buyoutFeeBps ?? 30;
  const isPaused = settingsState?.current.paused ?? false;
  const txLocked = busy || txConfirmState === "confirming" || (Boolean(wallet) && !walletNetworkOk);

  return (
    <div className="lv-shell">
      {/* Institutional Navbar */}
      <header className="lv-navbar">
        <div className="lv-brand">
          <img
            src={`${import.meta.env.BASE_URL}logosolo.png`}
            alt="LiquiVest"
            style={{ width: 36, height: 36, borderRadius: 8 }}
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = "none";
            }}
          />
          <div>
            <h1 className="lv-brand-title">LiquiVest Terminal</h1>
            <p className="lv-brand-sub">
              {tr(
                "Programmable Cardano Treasury & Fixed-Income Stream Factoring",
                "Tesorería Programable Cardano y Factoring de Streams",
              )}
            </p>
          </div>
        </div>

        <div className="lv-nav-actions">
          <select
            className="lv-select"
            aria-label={tr("Network selector", "Selector de red")}
            data-testid="network-selector"
            value={network}
            disabled={busy}
            onChange={(e) => switchNetwork(e.target.value as SelectedNetwork)}
          >
            <option value="preprod">Preprod Sandbox</option>
            <option value="mainnet">Mainnet</option>
          </select>
          <span className={`lv-pill ${isPaused ? "lv-pill-amber" : "lv-pill-emerald"}`}>
            {isPaused ? "PAUSED" : "LIVE"} · {providerLabel}
          </span>

          {wallet && contract && (
            <button
              className="lv-btn lv-btn-secondary"
              disabled={txLocked}
              onClick={() =>
                executeTx(tr("Mint 10,000 Demo tUSDM", "Mintear 10,000 Demo tUSDM"), () =>
                  contract.mintDemoToken({ assetName: "tUSDM", quantity: 10_000n }),
                )
              }
            >
              + Mint 10,000 tUSDM
            </button>
          )}

          <button
            className="lv-btn lv-btn-secondary"
            onClick={() => setLang(lang === "en" ? "es" : "en")}
          >
            {lang === "en" ? "ES" : "EN"}
          </button>

          {!wallet ? (
            <div style={{ display: "flex", gap: 6 }}>
              <select
                className="lv-select"
                style={{ width: 120 }}
                value={selectedWallet}
                onChange={(e) => setSelectedWallet(e.target.value)}
              >
                {(walletNames.length > 0 ? walletNames : ["eternl", "lace", "nami"]).map((w) => (
                  <option key={w} value={w}>
                    {w}
                  </option>
                ))}
              </select>
              <button className="lv-btn lv-btn-primary" disabled={busy} onClick={connectWallet}>
                {tr("Connect Wallet", "Conectar Wallet")}
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span className={`lv-pill mono ${walletNetworkOk ? "lv-pill-emerald" : "lv-pill-rose"}`}>
                {shortHash(address, 10, 6)}
              </span>
              <button
                className="lv-btn lv-btn-secondary"
                disabled={busy}
                onClick={disconnectWallet}
                title={tr("Disconnect / switch wallet", "Desconectar / cambiar wallet")}
              >
                {tr("Disconnect", "Salir")}
              </button>
            </div>
          )}
        </div>
      </header>

      {/* LV-17: network isolation banner */}
      <div
        className={`lv-banner ${network === "mainnet" ? "lv-banner-error" : "lv-banner-success"}`}
        style={{ fontWeight: 700 }}
        data-testid="network-banner"
        data-network={network}
      >
        {network === "mainnet"
          ? tr(
              "MAINNET — real ADA and real funds. Transactions are irreversible.",
              "MAINNET — ADA real y fondos reales. Las transacciones son irreversibles.",
            )
          : tr(
              "PREPROD SANDBOX — test ADA only. No real funds are used.",
              "PREPROD SANDBOX — solo ADA de prueba. No se usan fondos reales.",
            )}
        {rawWallet && !walletNetworkOk && (
          <span style={{ display: "block", marginTop: 4 }}>
            {tr(
              `Wallet is on the wrong network. Switch it to ${network} (networkId ${expectedNetworkId}).`,
              `La wallet está en la red incorrecta. Cambiala a ${network} (networkId ${expectedNetworkId}).`,
            )}
          </span>
        )}
      </div>

      {/* Global Live KPI Strip (works before wallet connect!) */}
      <section className="lv-kpi-grid">
        <div className="lv-kpi-card">
          <div className="lv-kpi-label">{tr("Global Protocol TVL", "TVL Global del Protocolo")}</div>
          <div className="lv-kpi-value mono">{fmtAda(kpis.totalTvlLov)} ADA</div>
          <div className="lv-kpi-sub">
            {tr(`Discovered on ${network}`, `Descubierto en ${network}`)}
          </div>
        </div>
        <div className="lv-kpi-card">
          <div className="lv-kpi-label">{tr(`Active Streams (${network})`, `Streams Activos (${network})`)}</div>
          <div className="lv-kpi-value mono">{streams.length}</div>
          <div className="lv-kpi-sub">
            {tr("Non-custodial Plutus V3 eUTxOs", "eUTxOs Plutus V3 no-custodiales")}
          </div>
        </div>
        <div className="lv-kpi-card">
          <div className="lv-kpi-label">{tr("Factoring Orderbook", "Orderbook Factoring")}</div>
          <div className="lv-kpi-value mono" style={{ color: "#34d399" }}>
            {kpis.listedCount > 0 ? `${kpis.bestApr.toFixed(1)}% APR` : "0 Listings"}
          </div>
          <div className="lv-kpi-sub">
            {tr(
              `${kpis.listedCount} listed · ${fmtAda(kpis.listedVolumeLov)} ADA volume`,
              `${kpis.listedCount} listados · ${fmtAda(kpis.listedVolumeLov)} ADA volumen`,
            )}
          </div>
        </div>
        <div className="lv-kpi-card">
          <div className="lv-kpi-label">{tr("Protocol Fee & Status", "Comisión y Estado")}</div>
          <div className="lv-kpi-value mono">{(buyoutFeeBps / 100).toFixed(2)}%</div>
          <div className="lv-kpi-sub">
            {tr("1.5 ADA min-UTxO floor · Non-custodial", "Piso 1.5 ADA · No-custodial")}
          </div>
        </div>
      </section>

      {/* Status Banner */}
      {statusMsg && (
        <div
          className={`lv-banner ${
            statusKind === "error"
              ? "lv-banner-error"
              : statusKind === "success"
                ? "lv-banner-success"
                : ""
          }`}
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span>{statusMsg}</span>
            {txConfirmState === "confirming" && (
              <span className="lv-pill lv-pill-amber">
                {tr("Confirming...", "Confirmando...")}
              </span>
            )}
            {txConfirmState === "confirmed" && (
              <span className="lv-pill lv-pill-emerald">{t.confirmed}</span>
            )}
          </div>
          {lastTxHash && (
            <a
              href={`${cardanoscanBase(network)}/transaction/${lastTxHash}`}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: "#38bdf8", fontWeight: 700 }}
            >
              {tr("View on Cardanoscan ↗", "Ver en Cardanoscan ↗")} ({shortHash(lastTxHash, 8, 6)})
            </a>
          )}
        </div>
      )}

      {wallet && statusKind === "error" && (
        <div className="lv-muted" style={{ fontSize: 12, marginTop: -6, marginBottom: 8 }}>
          {t.gasHint}
        </div>
      )}

      {/* 5 Institutional Product Tabs (+ Preprod-only Sandbox Guide) */}
      <nav className="lv-tabs">
        {(
          [
            ["streams", tr("Streams & Live Ticker", "Streams y Devengado")],
            ["market", tr(`Factoring Orderbook (${kpis.listedCount})`, `Orderbook Factoring (${kpis.listedCount})`)],
            ["create", tr("Create & Batch Payroll", "Crear y Nómina en Lote")],
            ["vault", tr("B2B Smart Wallet", "Bóveda Smart Wallet")],
            ["governance", tr("Governance & Proofs", "Gobernanza y Pruebas")],
            ...(network === "preprod" && demoEnabled
              ? ([["try", tr("Try Sandbox (5 min)", "Probar Sandbox (5 min)")]] as const)
              : []),
          ] as ReadonlyArray<readonly [TabId, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            className={`lv-tab ${activeTab === id ? "lv-tab-active" : ""}`}
            onClick={() => {
              setActiveTab(id);
              if (typeof window !== "undefined") {
                window.history.replaceState(null, "", `#${id}`);
              }
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* Tab Content */}
      {activeTab === "streams" && (
        <StreamsTab
          lang={lang}
          network={network}
          contract={contract}
          streams={streams}
          pkh={pkh}
          address={address}
          wallet={wallet}
          provider={provider}
          apiBase={
            (import.meta.env.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "") ||
            (typeof window !== "undefined" ? window.location.origin : "")
          }
          walletConnected={Boolean(wallet)}
          buyoutFeeBps={buyoutFeeBps}
          feeCollectorAddress={settingsState?.current.feeCollector ?? ""}
          nowMs={nowMs}
          busy={txLocked}
          onRefresh={refreshData}
          onExecuteTx={executeTx}
          onStatus={(msg, kind) => { setStatusMsg(msg); setStatusKind(kind === 'ok' ? 'success' : kind === 'error' ? 'error' : 'info'); }}
        />
      )}

      {activeTab === "market" && (
        <FactoringMarketTab
          lang={lang}
          network={network}
          contract={contract}
          streams={streams}
          pkh={pkh}
          walletConnected={Boolean(wallet)}
          buyoutFeeBps={buyoutFeeBps}
          nowMs={nowMs}
          busy={txLocked}
          onExecuteTx={executeTx}
        />
      )}

      {activeTab === "create" && (
        <CreateStreamTab
          lang={lang}
          contract={contract}
          walletAddress={address}
          walletAssets={walletAssets}
          walletConnected={Boolean(wallet)}
          busy={txLocked}
          onExecuteTx={executeTx}
        />
      )}

      {activeTab === "vault" &&
        (provider ? (
          <SmartWalletTab
            lang={lang}
            network={network}
            provider={provider}
            wallet={wallet}
            contract={contract}
            settingsClient={settingsClient}
            pkh={pkh}
            address={address}
            busy={txLocked}
            onExecuteTx={executeTx}
          />
        ) : (
          <div className="lv-card">
            {tr("Loading chain provider...", "Cargando proveedor de cadena...")}
          </div>
        ))}

      {activeTab === "governance" &&
        (provider ? (
          <GovernanceTab
            lang={lang}
            network={network}
            provider={provider}
            wallet={wallet}
            contract={contract}
            settingsClient={settingsClient}
            deployment={deployment}
            settingsState={settingsState}
            pkh={pkh}
            busy={txLocked}
            onDeploymentChange={(d) => {
              setDeployment(d);
              localStorage.setItem(deploymentStorageKey, JSON.stringify(d));
            }}
            onExecuteTx={executeTx}
          />
        ) : (
          <div className="lv-card">
            {tr("Loading chain provider...", "Cargando proveedor de cadena...")}
          </div>
        ))}

      {activeTab === "try" && network === "preprod" && demoEnabled && (
        <TrySandboxTab
          lang={lang}
          network={network}
          demoEnabled={demoEnabled}
          apiBase={
            (import.meta.env.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "") ||
            (typeof window !== "undefined" ? window.location.origin : "")
          }
          wallet={wallet}
          provider={provider}
          address={address}
          pkh={pkh}
          streams={streams}
          buyoutFeeBps={buyoutFeeBps}
          feeCollectorAddress={settingsState?.current.feeCollector ?? ""}
          busy={txLocked}
          onRefresh={refreshData}
          onJumpToStreams={() => {
            setActiveTab("streams");
            if (typeof window !== "undefined") {
              window.history.replaceState(null, "", "#streams");
            }
          }}
          onStatus={(msg, kind) => {
            setStatusMsg(msg);
            setStatusKind(kind === "ok" ? "success" : kind === "error" ? "error" : "info");
          }}
        />
      )}
    </div>
  );
}
