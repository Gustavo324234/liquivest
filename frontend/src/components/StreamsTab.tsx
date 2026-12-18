import { useState } from "react";
import { deserializeAddress } from "@meshsdk/core";
import type { BrowserWallet, UTxO } from "@meshsdk/core";
import {
  computeBuyoutSplit,
  verifySettlementTx,
  type DecodedStream,
  type GiftCardProvider,
  type LiquiVestContract,
  type OutRef,
} from "liquivest-off-chain";
import {
  apiBaseDefault,
  cancelSettlement,
  completeSettlement,
  getSettlement,
  offerSettlement,
  requestSettlement,
  streamRefKey,
  type SettlementRow,
} from "../settlements.ts";
import { assertNoOwnInputs } from "../settlement-guards.ts";
import {
  assertSameStreamUtxo,
  fetchStreamUtxoIndependent,
} from "../independent-chain.ts";
import type { Lang } from "../i18n.tsx";
import {
  calcImpliedYield,
  cardanoscanBase,
  fmtAda,
  fmtAdaLive,
  fmtDate,
  fmtRelative,
  shortHash,
  streamNativeAssets,
  streamTotalAda,
  vestedQuantity,
} from "../utils.ts";

type StreamFilter = "all" | "beneficiary" | "payer";
type ActiveDrawer =
  | { key: string; mode: "split" | "list" | "revoke" | "transfer" | "settle" }
  | null;

type Props = {
  lang: Lang;
  network: "preprod" | "preview" | "mainnet";
  contract: LiquiVestContract | null;
  streams: DecodedStream[];
  pkh: string;
  address: string;
  wallet: BrowserWallet | null;
  provider: GiftCardProvider | null;
  apiBase: string;
  walletConnected: boolean;
  buyoutFeeBps: number;
  feeCollectorAddress: string;
  nowMs: number;
  busy: boolean;
  onRefresh: () => void;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
  onStatus?: (msg: string, kind?: "ok" | "error" | "info") => void;
};

export function StreamsTab({
  lang,
  network,
  contract,
  streams,
  pkh,
  address,
  wallet,
  provider,
  apiBase,
  walletConnected,
  buyoutFeeBps,
  feeCollectorAddress,
  nowMs,
  busy,
  onRefresh,
  onExecuteTx,
  onStatus,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const [filter, setFilter] = useState<StreamFilter>("all");
  const [drawer, setDrawer] = useState<ActiveDrawer>(null);

  // Inline drawer states
  const [splitPct, setSplitPct] = useState(25);
  const [askAda, setAskAda] = useState("10");
  const [deadlineHrs, setDeadlineHrs] = useState("48");
 
  const [transferAddr, setTransferAddr] = useState("");
  const [settleAda, setSettleAda] = useState("10");

  const [settleBusy, setSettleBusy] = useState<string | null>(null);
  const [settlements, setSettlements] = useState<Record<string, SettlementRow>>({});

  const settlementFor = (stream: DecodedStream) =>
    settlements[streamRefKey(stream.utxo.input.txHash, stream.utxo.input.outputIndex)] || null;

  const upsertSettlement = (row: SettlementRow) => {
    const key = streamRefKey(row.streamRef.txHash, row.streamRef.outputIndex);
    setSettlements((prev) => ({ ...prev, [key]: row }));
  };

  const settleLovOf = (_s: DecodedStream) => BigInt(Math.round((Number(settleAda) || 0) * 1_000_000));

  const doRequestSettlement = async (s: DecodedStream) => {
    if (!wallet) throw new Error("Connect wallet first");
    const key = streamRefKey(s.utxo.input.txHash, s.utxo.input.outputIndex);
    setSettleBusy(key);
    try {
      const row = await requestSettlement({
        apiBase: apiBase || apiBaseDefault(),
        network,
        wallet,
        address,
        streamRef: { txHash: s.utxo.input.txHash, outputIndex: s.utxo.input.outputIndex },
        settleAmount: settleLovOf(s).toString(),
        lockerAddress: address,
      });
      upsertSettlement(row);
      onStatus?.(tr("Settlement request created (server-verified). Counterparty can now build/sign the offer.", "Solicitud de liquidación creada (verificada por servidor). La contraparte ya puede construir/firmar la oferta."), "ok");
    } catch (e) {
      onStatus?.(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSettleBusy(null);
    }
  };

  const doOfferSettlement = async (s: DecodedStream) => {
    if (!wallet || !contract) throw new Error("Connect wallet first");
    const key = streamRefKey(s.utxo.input.txHash, s.utxo.input.outputIndex);
    const current = settlementFor(s);
    if (!current) throw new Error("No settlement request found for this stream");
    setSettleBusy(key);
    try {
      onStatus?.(tr("Building settlement tx...", "Construyendo tx de liquidación..."), "info");
      const unsigned = await contract.mutualEarlySettle({
        streamUtxo: s.utxo,
        settleAmount: BigInt(current.settleAmount),
        lockerAddress: current.lockerAddress,
      });
      const unsignedCbor = unsigned.tx;
      onStatus?.(tr("Sign the settlement tx in your wallet (offer step, partial sign)...", "Firma la tx de liquidación en tu wallet (paso oferta, firma parcial)..."), "info");
      const signedCbor = await (wallet as any).signTx(unsignedCbor, true);
      const row = await offerSettlement({
        apiBase: apiBase || apiBaseDefault(),
        network,
        wallet,
        address,
        settlementId: current.id,
        txCbor: signedCbor,
        lockerAddress: current.lockerAddress,
      });
      upsertSettlement(row);
      onStatus?.(tr("Offer submitted and verified by server. Counterparty can co-sign.", "Oferta enviada y verificada por el servidor. La contraparte puede co-firmar."), "ok");
    } catch (e) {
      onStatus?.(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSettleBusy(null);
    }
  };

  const doCoSignAndComplete = async (s: DecodedStream) => {
    if (!wallet) throw new Error("Connect wallet first");
    const key = streamRefKey(s.utxo.input.txHash, s.utxo.input.outputIndex);
    const current = settlementFor(s);
    if (!current?.txCbor) throw new Error("No offered txCbor to co-sign");
    setSettleBusy(key);
    try {
      const fresh = await getSettlement({ apiBase: apiBase || apiBaseDefault(), network, settlementId: current.id });
      upsertSettlement(fresh);
      if (!fresh.txCbor) throw new Error("Offer has no txCbor");

      // Local safety gate (defense in depth): verify the offered tx before co-signing.
      if (!feeCollectorAddress) {
        throw new Error("Protocol settings not loaded; cannot verify the settlement");
      }
      if (fresh.lockerAddress !== address) {
        throw new Error("The server returned a different locker address than your wallet");
      }

      onStatus?.(
        tr(
          "Checking stream UTxO through an independent chain provider...",
          "Verificando el UTxO del stream con un proveedor independiente de cadena...",
        ),
        "info",
      );
      const networkId = network === "mainnet" ? 1 : 0;
      const independentUtxo = await fetchStreamUtxoIndependent(networkId, s.utxo.input);
      assertSameStreamUtxo(s.utxo, independentUtxo);

      onStatus?.(tr("Verifying offered tx locally...", "Verificando tx ofrecida localmente..."), "info");
      const cosignerRole = pkh === s.datum.schedule.locker.hash ? "locker" : "beneficiary";
      try {
        await verifySettlementTx({
          txCbor: fresh.txCbor,
          streamUtxo: independentUtxo as any,
          settleAmount: BigInt(fresh.settleAmount),
          feeCollectorAddress,
          buyoutFeeBps,
          cosignerRole,
          networkId: network === "mainnet" ? 1 : 0,
          lockerAddress: address,
          resolve: async (refs) => {
            if (!provider) throw new Error("Provider not ready");
            const uniq = new Map(refs.map((r) => [`${r.txHash}#${r.outputIndex}`, r]));
            const out: any[] = [];
            for (const ref of uniq.values()) {
              const utxos: UTxO[] = await (provider as any).fetchUTxOs(ref.txHash);
              const match = utxos.find((u) => u.input.txHash === ref.txHash && u.input.outputIndex === ref.outputIndex);
              if (!match) throw new Error(`UTxO not found on chain: ${ref.txHash}#${ref.outputIndex}`);
              out.push({ input: { txHash: ref.txHash, outputIndex: ref.outputIndex }, output: match.output });
            }
            return out;
          },
        });
      } catch (e: any) {
        if (e && e.name === "SettlementVerificationError" && e.unavailable) {
          throw new Error(
            tr(
              "Could not verify the transaction against chain data. Not signing. Retry.",
              "No se pudo verificar la transacción con datos de la cadena. No se firmó. Reintenta.",
            ),
          );
        }
        throw e;
      }

      await assertNoOwnInputs(wallet, fresh.txCbor);

      onStatus?.(tr("Co-signing the server-verified settlement tx...", "Co-firmando la tx de liquidación verificada por el servidor..."), "info");
      const signedCbor = await (wallet as any).signTx(fresh.txCbor, true);
      onStatus?.(tr("Submitting settlement tx...", "Enviando tx de liquidación..."), "info");
      const txHash = await (wallet as any).submitTx(signedCbor);
      const row = await completeSettlement({
        apiBase: apiBase || apiBaseDefault(),
        network,
        wallet,
        address,
        settlementId: fresh.id,
        txCbor: signedCbor,
      });
      upsertSettlement(row);
      onStatus?.(tr(`Settlement submitted: ${txHash}`, `Liquidación enviada: ${txHash}`), "ok");
      onRefresh();
    } catch (e) {
      onStatus?.(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSettleBusy(null);
    }
  };

  const doCancelSettlement = async (s: DecodedStream) => {
    if (!wallet) throw new Error("Connect wallet first");
    const key = streamRefKey(s.utxo.input.txHash, s.utxo.input.outputIndex);
    const current = settlementFor(s);
    if (!current) return;
    setSettleBusy(key);
    try {
      const row = await cancelSettlement({
        apiBase: apiBase || apiBaseDefault(),
        network,
        wallet,
        address,
        settlementId: current.id,
      });
      upsertSettlement(row);
      onStatus?.(tr("Settlement cancelled.", "Liquidación cancelada."), "ok");
    } catch (e) {
      onStatus?.(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSettleBusy(null);
    }
  };

  const filtered = streams.filter((s) => {
    if (filter === "beneficiary") return pkh && s.datum.schedule.beneficiary.hash === pkh;
    if (filter === "payer") return pkh && s.datum.schedule.locker.hash === pkh;
    return true;
  });

  const claimableMyStreams = streams.filter((s) => {
    if (!pkh || s.datum.schedule.beneficiary.hash !== pkh) return false;
    if (s.datum.buyout !== null && nowMs < s.datum.schedule.endTime) return false;
    const total = streamTotalAda(s);
    const vested = vestedQuantity(
      total,
      s.datum.schedule.startTime,
      s.datum.schedule.endTime,
      nowMs,
    );
    const unvested = total - vested;
    return s.lovelace > unvested;
  });

  function openDrawer(
    key: string,
    mode: "split" | "list" | "revoke" | "transfer" | "settle",
    stream: DecodedStream,
  ) {
    if (drawer?.key === key && drawer.mode === mode) {
      setDrawer(null);
      return;
    }
    if (mode === "list") {
      const remAda = Number(stream.lovelace) / 1_000_000;
      setAskAda(Math.max(5, Number((remAda * 0.88).toFixed(2))).toString());
      setDeadlineHrs("48");
    } else if (mode === "settle") {
      const remAda = Number(stream.lovelace) / 1_000_000;
      setSettleAda(Math.max(5, Number((remAda * 0.94).toFixed(2))).toString());
    } else if (mode === "split") {
      setSplitPct(25);
    } else if (mode === "transfer") {
      setTransferAddr("");
    }
    setDrawer({ key, mode });
  }

  return (
    <div>
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {(
              [
                ["all", tr(`All Global (${streams.length})`, `Todos Global (${streams.length})`)],
                ["beneficiary", tr("Incoming (Beneficiary)", "Entrantes (Beneficiario)")],
                ["payer", tr("Outgoing (Treasury)", "Salientes (Tesorería)")],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                className={`lv-btn ${filter === k ? "lv-btn-primary" : "lv-btn-secondary"}`}
                onClick={() => setFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {walletConnected && claimableMyStreams.length >= 2 && (
              <button
                className="lv-btn lv-btn-primary"
                disabled={busy || !contract}
                onClick={() =>
                  contract &&
                  onExecuteTx(
                    tr("Batch Claim All", "Reclamo en Lote"),
                    () =>
                      contract.claimStreams({
                        streamUtxos: claimableMyStreams.map((s) => s.utxo),
                      }),
                  )
                }
              >
                {tr(
                  `Batch Claim All (${claimableMyStreams.length} in 1 Tx)`,
                  `Cobrar Todo (${claimableMyStreams.length} en 1 Tx)`,
                )}
              </button>
            )}
            <button className="lv-btn lv-btn-secondary" disabled={busy} onClick={onRefresh}>
              {tr("Refresh Chain", "Actualizar Red")}
            </button>
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="lv-card" style={{ textAlign: "center", padding: 36 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-secondary)" }}>
            {tr(
              "No streams found for this filter.",
              "No se encontraron streams para este filtro.",
            )}
          </div>
        </div>
      ) : (
        filtered.map((s) => {
          const key = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
          const totalAda = streamTotalAda(s);
          const vested = vestedQuantity(
            totalAda,
            s.datum.schedule.startTime,
            s.datum.schedule.endTime,
            nowMs,
          );
          const unvested = totalAda - vested;
          const claimable = s.lovelace > unvested ? s.lovelace - unvested : 0n;
          const vestedPct =
            totalAda > 0n
              ? Math.min(100, Math.max(0, Number((vested * 10000n) / totalAda) / 100))
              : 0;
          const isBeneficiary = Boolean(pkh && s.datum.schedule.beneficiary.hash === pkh);
          const isLocker = Boolean(pkh && s.datum.schedule.locker.hash === pkh);
          const nativeAssets = streamNativeAssets(s);
          const stakeCred = (() => {
            try {
              return deserializeAddress(s.utxo.output.address).stakeCredentialHash;
            } catch {
              return "";
            }
          })();

          const listedInfo =
            s.datum.buyout !== null && s.datum.buyout.askPolicy === "" && s.datum.buyout.askName === ""
              ? calcImpliedYield({
                  remainingLovelace: s.lovelace,
                  askLovelace: s.datum.buyout.askAmount,
                  endTimeMs: s.datum.schedule.endTime,
                  nowMs,
                })
              : null;

          const activeMode = drawer?.key === key ? drawer.mode : null;

          return (
            <div key={key} className="lv-stream-card">
              <div className="lv-card-header" style={{ marginBottom: 12 }}>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <a
                    href={`${cardanoscanBase(network)}/transaction/${s.utxo.input.txHash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                    style={{ color: "#38bdf8", textDecoration: "none", fontSize: 13, fontWeight: 600 }}
                  >
                    {shortHash(s.utxo.input.txHash, 10, 8)}#{s.utxo.input.outputIndex}
                  </a>
                  <span className={`lv-pill ${s.datum.revocable ? "lv-pill-amber" : "lv-pill-emerald"}`}>
                    {s.datum.revocable
                      ? tr("Revocable Escrow", "Escrow Revocable")
                      : tr("Confirmed Irrevocable", "Irrevocable Confirmado")}
                  </span>
                  {stakeCred && (
                    <span className="lv-pill lv-pill-indigo">
                      {tr("Staking Retained", "Staking Preservado")}
                    </span>
                  )}
                  {s.datum.buyout !== null && listedInfo && (
                    <span className="lv-pill lv-pill-emerald">
                      {tr(
                        `Listed @ ${fmtAda(s.datum.buyout.askAmount)} ADA (${listedInfo.impliedAprPct.toFixed(1)}% APR)`,
                        `Listado @ ${fmtAda(s.datum.buyout.askAmount)} ADA (${listedInfo.impliedAprPct.toFixed(1)}% APR)`,
                      )}
                    </span>
                  )}
                  {isBeneficiary && (
                    <span className="lv-pill" style={{ color: "#34d399" }}>
                      {tr("You: Beneficiary", "Vos: Beneficiario")}
                    </span>
                  )}
                  {isLocker && (
                    <span className="lv-pill" style={{ color: "#a5b4fc" }}>
                      {tr("You: Treasury", "Vos: Tesorería")}
                    </span>
                  )}
                </div>

                <div style={{ textAlign: "right" }}>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800 }}>
                    {fmtAda(s.lovelace)} <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>ADA</span>
                  </div>
                  {nativeAssets.map((na) => (
                    <div key={`${na.policyId}${na.assetName}`} className="mono" style={{ fontSize: 12, color: "#34d399" }}>
                      + {na.inUtxo.toString()} {na.label}
                    </div>
                  ))}
                </div>
              </div>

              {/* Real-time 1s accrued ticker */}
              <div className="lv-grid-3" style={{ marginBottom: 12 }}>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", textTransform: "uppercase" }}>
                    {tr("Live Accrued (Total)", "Devengado en Vivo (Total)")}
                  </div>
                  <div className="mono" style={{ fontSize: 15, fontWeight: 700, color: "#34d399" }}>
                    {fmtAdaLive(vested)} / {fmtAda(totalAda)} ADA
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", textTransform: "uppercase" }}>
                    {tr("Claimable Now", "Disponible para Cobrar")}
                  </div>
                  <div className="mono" style={{ fontSize: 15, fontWeight: 700 }}>
                    {fmtAdaLive(claimable)} ADA
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", textTransform: "uppercase" }}>
                    {tr("Schedule Maturity", "Vencimiento")}
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>
                    {fmtRelative(s.datum.schedule.endTime, nowMs)}{" "}
                    <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                      ({fmtDate(s.datum.schedule.endTime)})
                    </span>
                  </div>
                </div>
              </div>

              <div className="lv-progress-track" style={{ marginBottom: 14 }}>
                <div className="lv-progress-fill" style={{ width: `${vestedPct}%` }} />
              </div>

              {/* Action buttons */}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {isBeneficiary && (
                  <>
                    <button
                      className="lv-btn lv-btn-primary"
                      disabled={busy || !contract || claimable === 0n || (s.datum.buyout !== null && nowMs < s.datum.schedule.endTime)}
                      onClick={() =>
                        contract &&
                        onExecuteTx(tr("Claim Accrued", "Cobrar Devengado"), () =>
                          contract.claimStream({ streamUtxo: s.utxo }),
                        )
                      }
                    >
                      {tr(`Claim ${fmtAda(claimable)} ADA`, `Cobrar ${fmtAda(claimable)} ADA`)}
                    </button>

                    {s.datum.buyout === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "split", s)}
                      >
                        {tr("Split eUTxO", "Dividir eUTxO")}
                      </button>
                    )}

                    {!s.datum.revocable && s.datum.buyout === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "list", s)}
                      >
                        {tr("List for Factoring", "Listar en Factoring")}
                      </button>
                    )}

                    {s.datum.buyout !== null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() =>
                          contract &&
                          onExecuteTx(tr("Cancel Listing", "Cancelar Venta"), () =>
                            contract.cancelBuyout({ streamUtxo: s.utxo }),
                          )
                        }
                      >
                        {tr("Cancel Listing", "Cancelar Venta")}
                      </button>
                    )}

                    {!s.datum.revocable && s.datum.buyout === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "transfer", s)}
                      >
                        {tr("Transfer", "Transferir")}
                      </button>
                    )}
                  </>
                )}

                {isLocker && (
                  <>
                    {s.datum.revocable && s.datum.buyout === null && !isBeneficiary && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "split", s)}
                      >
                        {tr("Split Milestone", "Dividir Hito")}
                      </button>
                    )}
                    {s.datum.revocable && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() =>
                          contract &&
                          onExecuteTx(tr("Confirm Irrevocable", "Confirmar Irrevocable"), () =>
                            contract.confirmStream({ streamUtxo: s.utxo }),
                          )
                        }
                      >
                        {tr("Confirm Irrevocable", "Confirmar Irrevocable")}
                      </button>
                    )}
                    {!s.datum.revocable && nowMs < s.datum.schedule.endTime && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "settle", s)}
                      >
                        {tr("Dynamic Discount (Early Settle)", "Descuento Dinámico (Liquidar)")}
                      </button>
                    )}
                    {s.datum.revocable && (
                      <button
                        className="lv-btn lv-btn-danger"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "revoke", s)}
                      >
                        {tr("Fair Clawback (Revoke)", "Revocación Justa")}
                      </button>
                    )}

                    {nowMs > s.datum.schedule.recoveryTime && (
                      <button
                        className="lv-btn lv-btn-danger"
                        disabled={busy || !contract}
                        onClick={() =>
                          contract &&
                          onExecuteTx(tr("Recover Expired", "Recuperar Expirado"), () =>
                            contract.cancelStream({ streamUtxo: s.utxo }),
                          )
                        }
                      >
                        {tr("Recover Expired", "Recuperar Expirado")}
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Inline SplitStream Drawer */}
              {activeMode === "split" && contract && (
                <div className="lv-inline-drawer">
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                    <strong>{tr("eUTxO Partial Factoring Split", "División Parcial eUTxO (SplitStream)")}</strong>
                    <span className="mono" style={{ color: "#34d399" }}>{splitPct}% / {100 - splitPct}%</span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={90}
                    step={5}
                    value={splitPct}
                    onChange={(e) => setSplitPct(Number(e.target.value))}
                    className="lv-slider"
                  />
                  <div className="lv-grid-2" style={{ marginTop: 12 }}>
                    <div className="lv-kpi-card" style={{ padding: 12 }}>
                      <div className="lv-kpi-label">{tr("Child Stream A (Sell / Liquid)", "Stream Hijo A (Vender)")}</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>
                        {fmtAda((s.lovelace * BigInt(splitPct)) / 100n)} ADA
                      </div>
                    </div>
                    <div className="lv-kpi-card" style={{ padding: 12 }}>
                      <div className="lv-kpi-label">{tr("Child Stream B (Hold)", "Stream Hijo B (Conservar)")}</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>
                        {fmtAda(s.lovelace - (s.lovelace * BigInt(splitPct)) / 100n)} ADA
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button
                      className="lv-btn lv-btn-primary"
                      disabled={busy}
                      onClick={() =>
                        onExecuteTx(tr("Split Stream", "Dividir Stream"), () =>
                          contract.splitStream({
                            streamUtxo: s.utxo,
                            splitBps: splitPct * 100,
                          }),
                        )
                      }
                    >
                      {tr("Execute SplitStream Tx", "Ejecutar SplitStream Tx")}
                    </button>
                    <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                      {tr("Close", "Cerrar")}
                    </button>
                  </div>
                </div>
              )}

              {/* Inline ListForBuyout Drawer */}
              {activeMode === "list" && contract && (() => {
                const askLov = BigInt(Math.round((Number(askAda) || 0) * 1_000_000));
                const preview = calcImpliedYield({
                  remainingLovelace: s.lovelace,
                  askLovelace: askLov,
                  endTimeMs: s.datum.schedule.endTime,
                  nowMs,
                });
                const split = askLov >= 5_000_000n ? computeBuyoutSplit(askLov, buyoutFeeBps) : null;
                return (
                  <div className="lv-inline-drawer">
                    <strong style={{ display: "block", marginBottom: 10 }}>
                      {tr("List Stream on Global Factoring Orderbook", "Listar Stream en Orderbook Global")}
                    </strong>
                    <div className="lv-grid-2">
                      <div>
                        <label className="lv-label">{tr("Ask Price (ADA, min 5)", "Precio Pedido (ADA, mín 5)")}</label>
                        <input
                          className="lv-input mono"
                          type="number"
                          min="5"
                          step="0.5"
                          value={askAda}
                          onChange={(e) => setAskAda(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="lv-label">{tr("Offer Expiry (hours, optional)", "Expiración (horas, opcional)")}</label>
                        <input
                          className="lv-input mono"
                          type="number"
                          min="0"
                          value={deadlineHrs}
                          onChange={(e) => setDeadlineHrs(e.target.value)}
                        />
                      </div>
                    </div>
                    {split && (
                      <div className="lv-grid-3" style={{ marginTop: 12 }}>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Discount / Buyer APR", "Descuento / APR Comprador")}</div>
                          <div className="mono" style={{ fontWeight: 700, color: "#34d399" }}>
                            {preview.discountPct.toFixed(1)}% ({preview.impliedAprPct.toFixed(1)}% APR)
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Seller Net Cash", "Neto Vendedor")}</div>
                          <div className="mono" style={{ fontWeight: 700 }}>{fmtAda(split.sellerNet)} ADA</div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Protocol Fee", "Comisión Protocolo")}</div>
                          <div className="mono" style={{ fontWeight: 700 }}>{fmtAda(split.fee)} ADA</div>
                        </div>
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                      <button
                        className="lv-btn lv-btn-primary"
                        disabled={busy || askLov < 5_000_000n}
                        onClick={() => {
                          const hrs = Number(deadlineHrs);
                          const deadline = hrs > 0 ? Date.now() + hrs * 3_600_000 : undefined;
                          onExecuteTx(tr("List for Factoring", "Listar en Factoring"), () =>
                            contract.listForBuyout({
                              streamUtxo: s.utxo,
                              askPolicy: "",
                              askName: "",
                              askAmount: askLov,
                              deadline: deadline ?? undefined,
                            }),
                          );
                        }}
                      >
                        {tr("Publish Listing", "Publicar Oferta")}
                      </button>
                      <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                        {tr("Close", "Cerrar")}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Inline Fair Clawback Drawer */}
              {activeMode === "revoke" && contract && (() => {
                const workerGets = claimable;
                const treasuryGets = s.lovelace > workerGets ? s.lovelace - workerGets : 0n;
                const workerPct = s.lovelace > 0n ? Number((workerGets * 100n) / s.lovelace) : 0;
                return (
                  <div className="lv-inline-drawer">
                    <strong style={{ display: "block", marginBottom: 8 }}>
                      {tr("Fair Clawback Preview (Asymmetric Upper-Bound Settlement)", "Vista Previa de Revocación Justa")}
                    </strong>
                    <div className="lv-progress-track" style={{ marginBottom: 10 }}>
                      <div className="lv-progress-fill" style={{ width: `${workerPct}%` }} />
                    </div>
                    <div className="lv-grid-2" style={{ marginBottom: 12 }}>
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Paid to Beneficiary (Accrued)", "Pagado al Beneficiario (Devengado)")}</div>
                        <div className="mono" style={{ fontWeight: 700, color: "#34d399" }}>{fmtAda(workerGets)} ADA</div>
                      </div>
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Returned to Treasury (Unvested)", "Devuelto a Tesorería (No Devengado)")}</div>
                        <div className="mono" style={{ fontWeight: 700 }}>{fmtAda(treasuryGets)} ADA</div>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        className="lv-btn lv-btn-danger"
                        disabled={busy}
                        onClick={() =>
                          onExecuteTx(tr("Fair Clawback", "Revocación Justa"), () =>
                            contract.revokeStream({
                              streamUtxo: s.utxo,
                            }),
                          )
                        }
                      >
                        {tr("Confirm Fair Revoke", "Confirmar Revocación")}
                      </button>
                      <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                        {tr("Close", "Cerrar")}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Inline Transfer Drawer */}
              {activeMode === "transfer" && contract && (
                <div className="lv-inline-drawer">
                  <label className="lv-label">{tr("New Beneficiary Address (addr_test1...)", "Nueva Dirección Beneficiaria (addr_test1...)")}</label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      className="lv-input mono"
                      placeholder="addr_test1..."
                      value={transferAddr}
                      onChange={(e) => setTransferAddr(e.target.value)}
                    />
                    <button
                      className="lv-btn lv-btn-primary"
                      disabled={busy || !transferAddr.trim()}
                      onClick={() => {
                        const info = deserializeAddress(transferAddr.trim());
                        const stake = info.stakeCredentialHash
                          ? { kind: info.stakeScriptCredentialHash ? "script" : "key", hash: info.stakeScriptCredentialHash || info.stakeCredentialHash } as const
                          : null;
                        onExecuteTx(tr("Transfer Beneficiary", "Transferir Beneficiario"), () =>
                          contract.transferBeneficiary({
                            streamUtxo: s.utxo,
                            newBeneficiary: { kind: "key", hash: info.pubKeyHash },
                            newBeneficiaryStake: stake,
                          }),
                        );
                      }}
                    >
                      {tr("Transfer", "Transferir")}
                    </button>
                    <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                      {tr("Close", "Cerrar")}
                    </button>
                  </div>
                </div>
              )}

              {/* Inline MutualEarlySettle (Dynamic Discounting) Drawer */ }
              {activeMode === "settle" && contract && (() => {
                const settleLov = BigInt(Math.round((Number(settleAda) || 0) * 1_000_000));
                const validSettle = settleLov >= 5_000_000n && settleLov <= s.lovelace;
                const split = validSettle ? computeBuyoutSplit(settleLov, buyoutFeeBps) : null;
                const daoSavings = s.lovelace > settleLov ? s.lovelace - settleLov : 0n;
                const sr = settlementFor(s);
                const isLocker = pkh === s.datum.schedule.locker.hash;
                const isBeneficiaryParty = pkh === s.datum.schedule.beneficiary.hash;
                const thisBusy = settleBusy === key;
                return (
                  <div className="lv-inline-drawer">
                    <strong style={{ display: "block", marginBottom: 6 }}>
                      {tr(
                        "Dynamic Discounting — MutualEarlySettle (2-step co-sign)",
                        "Descuento Dinámico — MutualEarlySettle (co-firma en 2 pasos)",
                      )}
                    </strong>
                    <p style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 0, marginBottom: 10 }}>
                      {tr(
                        "Safe 2-step flow: (1) locker requests, (2) counterparty builds+signs+offers (server verifies tx), (3) locker reviews and co-signs+submits. The server never signs and never moves funds.",
                        "Flujo seguro en 2 pasos: (1) locker solicita, (2) contraparte construye+firma+oferta (servidor verifica tx), (3) locker revisa y co-firma+envía. El servidor nunca firma ni mueve fondos.",
                      )}
                    </p>
                    <label className="lv-label">{tr("Early Settlement Amount (ADA, min 5)", "Monto de Liquidación Anticipada (ADA, mín 5)")}</label>
                    <input
                      className="lv-input mono"
                      type="number"
                      min="5"
                      step="0.5"
                      value={settleAda}
                      onChange={(e) => setSettleAda(e.target.value)}
                    />
                    {split && (
                      <div className="lv-grid-3" style={{ marginTop: 12 }}>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Beneficiary Net Cash", "Neto Beneficiario Hoy")}</div>
                          <div className="mono" style={{ fontWeight: 700, color: "#34d399" }}>{fmtAda(split.sellerNet)} ADA</div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Treasury Savings Unlocked", "Ahorro Tesorería Liberado")}</div>
                          <div className="mono" style={{ fontWeight: 700, color: "#38bdf8" }}>+{fmtAda(daoSavings)} ADA</div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{tr("Protocol Fee (0.30%)", "Comisión Protocolo (0.30%)")}</div>
                          <div className="mono" style={{ fontWeight: 700 }}>{fmtAda(split.fee)} ADA</div>
                        </div>
                      </div>
                    )}

                    {sr && (
                      <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: "rgba(255,255,255,0.04)", fontSize: 12 }}>
                        <div><strong>{tr("Settlement", "Liquidación")}:</strong> <span className="mono">{sr.id.slice(0, 12)}…</span> · <span className="lv-pill">{sr.status}</span></div>
                        <div className="mono" style={{ marginTop: 4, color: "var(--text-muted)", wordBreak: "break-all" }}>
                          {tr("Amount", "Monto")}: {fmtAda(BigInt(sr.settleAmount))} ADA · {tr("Locker", "Locker") }: {shortHash(sr.lockerAddress, 14, 10)}
                        </div>
                      </div>
                    )}

                    <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                      {isLocker && (!sr || sr.status === "cancelled" || sr.status === "completed") && (
                        <button
                          className="lv-btn lv-btn-primary"
                          disabled={busy || thisBusy || !validSettle}
                          onClick={() => doRequestSettlement(s)}
                        >
                          {thisBusy ? tr("Working...", "Trabajando...") : tr("1) Request Settlement (locker)", "1) Solicitar Liquidación (locker)")}
                        </button>
                      )}
                      {isBeneficiaryParty && sr && sr.status === "requested" && (
                        <button
                          className="lv-btn lv-btn-primary"
                          disabled={busy || thisBusy}
                          onClick={() => doOfferSettlement(s)}
                        >
                          {thisBusy ? tr("Working...", "Trabajando...") : tr("2) Build + Sign + Offer (beneficiary)", "2) Construir + Firmar + Ofertar (beneficiario)")}
                        </button>
                      )}
                      {isLocker && sr && sr.status === "offered" && (
                        <button
                          className="lv-btn lv-btn-primary"
                          disabled={busy || thisBusy}
                          onClick={() => doCoSignAndComplete(s)}
                        >
                          {thisBusy ? tr("Working...", "Trabajando...") : tr("3) Co-sign + Submit (locker)", "3) Co-firmar + Enviar (locker)")}
                        </button>
                      )}
                      {sr && (sr.status === "requested" || sr.status === "offered") && (isLocker || isBeneficiaryParty) && (
                        <button className="lv-btn lv-btn-secondary" disabled={busy || thisBusy} onClick={() => doCancelSettlement(s)}>
                          {tr("Cancel", "Cancelar")}
                        </button>
                      )}
                      {!isLocker && !isBeneficiaryParty && (
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{tr("Connect as locker or beneficiary to settle.", "Conecta como locker o beneficiario para liquidar.")}</span>
                      )}
                      <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                        {tr("Close", "Cerrar")}
                      </button>
                    </div>
                    <p style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 10, marginBottom: 0 }}>
                      {tr("Server verifies the offered tx (amounts, parties, no third-party inputs) before the locker can co-sign. You always sign in your own wallet.", "El servidor verifica la tx ofrecida (montos, partes, sin inputs de terceros) antes de que el locker co-firme. Siempre firmas en tu propia wallet.")}
                    </p>
                  </div>
                );
              })()}
            </div>
          );
        })
      )}
    </div>
  );
}