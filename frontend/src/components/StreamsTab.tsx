import { useState } from "react";
import { deserializeAddress } from "@meshsdk/core";
import {
  computeBuyoutSplit,
  type DecodedStream,
  type LiquiVestContract,
} from "liquivest-off-chain";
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
  | { key: string; mode: "split" | "list" | "revoke" | "topup" | "transfer" | "settle" }
  | null;

type Props = {
  lang: Lang;
  network: "preprod" | "preview" | "mainnet";
  contract: LiquiVestContract | null;
  streams: DecodedStream[];
  pkh: string;
  address: string;
  walletConnected: boolean;
  buyoutFeeBps: number;
  nowMs: number;
  busy: boolean;
  onRefresh: () => void;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
};

export function StreamsTab({
  lang,
  network,
  contract,
  streams,
  pkh,
  address,
  walletConnected,
  buyoutFeeBps,
  nowMs,
  busy,
  onRefresh,
  onExecuteTx,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const [filter, setFilter] = useState<StreamFilter>("all");
  const [drawer, setDrawer] = useState<ActiveDrawer>(null);

  // Inline drawer states
  const [splitPct, setSplitPct] = useState(25);
  const [askAda, setAskAda] = useState("10");
  const [deadlineHrs, setDeadlineHrs] = useState("48");
  const [topupAda, setTopupAda] = useState("10");
  const [transferAddr, setTransferAddr] = useState("");
  const [settleAda, setSettleAda] = useState("10");

  const filtered = streams.filter((s) => {
    if (filter === "beneficiary") return pkh && s.datum.schedule.beneficiary.hash === pkh;
    if (filter === "payer") return pkh && s.datum.schedule.locker.hash === pkh;
    return true;
  });

  const claimableMyStreams = streams.filter((s) => {
    if (!pkh || s.datum.schedule.beneficiary.hash !== pkh) return false;
    if (s.datum.buyoutAsk !== null && nowMs < s.datum.schedule.endTime) return false;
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
    mode: "split" | "list" | "revoke" | "topup" | "transfer" | "settle",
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
    } else if (mode === "topup") {
      setTopupAda("10");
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
            s.datum.buyoutAsk !== null
              ? calcImpliedYield({
                  remainingLovelace: s.lovelace,
                  askLovelace: s.datum.buyoutAsk,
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
                  {s.datum.buyoutAsk !== null && listedInfo && (
                    <span className="lv-pill lv-pill-emerald">
                      {tr(
                        `Listed @ ${fmtAda(s.datum.buyoutAsk)} ADA (${listedInfo.impliedAprPct.toFixed(1)}% APR)`,
                        `Listado @ ${fmtAda(s.datum.buyoutAsk)} ADA (${listedInfo.impliedAprPct.toFixed(1)}% APR)`,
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
                      disabled={busy || !contract || claimable === 0n || (s.datum.buyoutAsk !== null && nowMs < s.datum.schedule.endTime)}
                      onClick={() =>
                        contract &&
                        onExecuteTx(tr("Claim Accrued", "Cobrar Devengado"), () =>
                          contract.claimStream({ streamUtxo: s.utxo }),
                        )
                      }
                    >
                      {tr(`Claim ${fmtAda(claimable)} ADA`, `Cobrar ${fmtAda(claimable)} ADA`)}
                    </button>

                    {s.datum.buyoutAsk === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "split", s)}
                      >
                        {tr("Split eUTxO", "Dividir eUTxO")}
                      </button>
                    )}

                    {!s.datum.revocable && s.datum.buyoutAsk === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "list", s)}
                      >
                        {tr("List for Factoring", "Listar en Factoring")}
                      </button>
                    )}

                    {s.datum.buyoutAsk !== null && (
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

                    {!s.datum.revocable && s.datum.buyoutAsk === null && (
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
                    {s.datum.revocable && s.datum.buyoutAsk === null && !isBeneficiary && (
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
                    {nowMs < s.datum.schedule.startTime && s.datum.buyoutAsk === null && (
                      <button
                        className="lv-btn lv-btn-secondary"
                        disabled={busy || !contract}
                        onClick={() => openDrawer(key, "topup", s)}
                      >
                        {tr("Top-Up", "Recargar (Top-Up)")}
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
                              askLovelace: askLov,
                              deadline,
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

              {/* Inline Top-Up Drawer */}
              {activeMode === "topup" && contract && (
                <div className="lv-inline-drawer">
                  <label className="lv-label">{tr("Add ADA before stream starts", "Agregar ADA antes del inicio")}</label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      className="lv-input mono"
                      type="number"
                      min="1"
                      value={topupAda}
                      onChange={(e) => setTopupAda(e.target.value)}
                    />
                    <button
                      className="lv-btn lv-btn-primary"
                      disabled={busy}
                      onClick={() =>
                        onExecuteTx(tr("Top-Up Stream", "Recargar Stream"), () =>
                          contract.topUp({
                            streamUtxo: s.utxo,
                            addedLovelace: BigInt(Math.round((Number(topupAda) || 0) * 1_000_000)),
                          }),
                        )
                      }
                    >
                      {tr("Top-Up", "Recargar")}
                    </button>
                    <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                      {tr("Close", "Cerrar")}
                    </button>
                  </div>
                </div>
              )}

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
                        onExecuteTx(tr("Transfer Beneficiary", "Transferir Beneficiario"), () =>
                          contract.transferBeneficiary({
                            streamUtxo: s.utxo,
                            newBeneficiary: { kind: "key", hash: info.pubKeyHash },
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

              {/* Inline MutualEarlySettle (Dynamic Discounting) Drawer */}
              {activeMode === "settle" && contract && (() => {
                const settleLov = BigInt(Math.round((Number(settleAda) || 0) * 1_000_000));
                const validSettle = settleLov >= 5_000_000n && settleLov <= s.lovelace;
                const split = validSettle ? computeBuyoutSplit(settleLov, buyoutFeeBps) : null;
                const daoSavings = s.lovelace > settleLov ? s.lovelace - settleLov : 0n;
                return (
                  <div className="lv-inline-drawer">
                    <strong style={{ display: "block", marginBottom: 6 }}>
                      {tr(
                        "Dynamic Discounting — MutualEarlySettle (Zero Double Capital)",
                        "Descuento Dinámico — MutualEarlySettle (Cero Doble Capital)",
                      )}
                    </strong>
                    <p style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 0, marginBottom: 10 }}>
                      {tr(
                        "Dual-signed by Treasury + Beneficiary: closes this locked UTxO directly, pays Beneficiary instant cash, collects 0.30% protocol fee, and releases the discount savings back to Treasury immediately.",
                        "Firma dual Tesorería + Beneficiario: cierra este mismo UTxO bloqueado, paga efectivo inmediato al Beneficiario, cobra 0.30% de fee y libera el ahorro directo a la Tesorería sin capital extra.",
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
                    <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                      <button
                        className="lv-btn lv-btn-primary"
                        disabled={busy || !validSettle}
                        onClick={() =>
                          onExecuteTx(tr("Mutual Early Settle", "Liquidación Anticipada Mutua"), () =>
                            contract.mutualEarlySettle({
                              streamUtxo: s.utxo,
                              settleLovelace: settleLov,
                            }),
                          )
                        }
                      >
                        {tr("Build Dual-Signed Settlement Tx", "Construir Tx de Liquidación Dual")}
                      </button>
                      <button className="lv-btn lv-btn-secondary" onClick={() => setDrawer(null)}>
                        {tr("Close", "Cerrar")}
                      </button>
                    </div>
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
