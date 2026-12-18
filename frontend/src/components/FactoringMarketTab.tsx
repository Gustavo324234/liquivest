import { useMemo, useState } from "react";
import { computeBuyoutSplit, type DecodedStream, type LiquiVestContract } from "liquivest-off-chain";
import type { Lang } from "../i18n.tsx";
import {
  calcImpliedYield,
  cardanoscanBase,
  fmtAda,
  fmtRelative,
  isStreamFullySolvent,
  shortHash,
  streamNativeAssets,
} from "../utils.ts";

type SortMode = "apy" | "discount";

type Props = {
  lang: Lang;
  network: "preprod" | "preview" | "mainnet";
  contract: LiquiVestContract | null;
  streams: DecodedStream[];
  pkh: string;
  walletConnected: boolean;
  buyoutFeeBps: number;
  nowMs: number;
  busy: boolean;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
};

export function FactoringMarketTab({
  lang,
  network,
  contract,
  streams,
  pkh,
  walletConnected,
  buyoutFeeBps,
  nowMs,
  busy,
  onExecuteTx,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const [sortBy, setSortBy] = useState<SortMode>("apy");
  const [selected, setSelected] = useState<DecodedStream | null>(null);

  const listings = useMemo(() => {
    const active = streams
      .filter(
        (s) =>
          s.datum.buyout !== null &&
          (s.datum.buyout.deadline === null || nowMs <= s.datum.buyout.deadline) &&
          nowMs < s.datum.schedule.endTime &&
          isStreamFullySolvent(s, nowMs),
      )
      .map((s) => {
        const ask = s.datum.buyout!.askAmount;
        const isAdaAsk = s.datum.buyout!.askPolicy === "" && s.datum.buyout!.askName === "";
        const y = isAdaAsk
          ? calcImpliedYield({
              remainingLovelace: s.lovelace,
              askLovelace: ask,
              endTimeMs: s.datum.schedule.endTime,
              nowMs,
            })
          : { discountPct: 0, netProfitLovelace: 0n, roiPct: 0, impliedAprPct: 0, netSpreadAprPct: 0, daysRemaining: Math.max(0.01, (s.datum.schedule.endTime - nowMs) / 86_400_000) };
        return { stream: s, ask, isAdaAsk, ...y };
      });
    active.sort((a, b) =>
      sortBy === "apy" ? b.impliedAprPct - a.impliedAprPct : b.discountPct - a.discountPct,
    );
    return active;
  }, [streams, sortBy, nowMs]);

  return (
    <div>
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <h2 className="lv-card-title">
              {tr("Secondary Factoring Orderbook (Fixed-Income Yield)", "Orderbook Secundario de Factoring (Renta Fija)")}
            </h2>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-secondary)" }}>
              {tr(
                "Acquire irrevocable locked vesting streams at a discount. Seller receives instant liquidity; protocol collects 0.30% (1.5 ADA floor) atomically.",
                "Adquirí streams irrevocables con descuento. El vendedor recibe liquidez inmediata y el protocolo cobra 0.30% (piso 1.5 ADA) de forma atómica.",
              )}
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className={`lv-btn ${sortBy === "apy" ? "lv-btn-primary" : "lv-btn-secondary"}`}
              onClick={() => setSortBy("apy")}
            >
              {tr("Highest Implied APR %", "Mayor APR Implícito %")}
            </button>
            <button
              className={`lv-btn ${sortBy === "discount" ? "lv-btn-primary" : "lv-btn-secondary"}`}
              onClick={() => setSortBy("discount")}
            >
              {tr("Largest Discount %", "Mayor Descuento %")}
            </button>
          </div>
        </div>
      </div>

      {listings.length === 0 ? (
        <div className="lv-card" style={{ textAlign: "center", padding: 36 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-secondary)" }}>
            {tr(
              "No active factoring listings on-chain right now. List an irrevocable stream from Tab 1.",
              "No hay streams listados en este momento. Listá un stream irrevocable desde la Pestaña 1.",
            )}
          </div>
        </div>
      ) : (
        <div className="lv-card lv-table-wrap">
          <table className="lv-table">
            <thead>
              <tr>
                <th>{tr("Stream UTxO", "Stream UTxO")}</th>
                <th>{tr("Locked Value", "Valor Bloqueado")}</th>
                <th>{tr("Ask Price", "Precio Pedido")}</th>
                <th>{tr("Discount", "Descuento")}</th>
                <th>{tr("Net Profit", "Ganancia Neta")}</th>
                <th>{tr("Implied APR", "APR Implícito")}</th>
                <th>{tr("Maturity", "Vencimiento")}</th>
                <th style={{ textAlign: "right" }}>{tr("Action", "Acción")}</th>
              </tr>
            </thead>
            <tbody>
              {listings.map((item) => {
                const { stream: s, ask, discountPct, netProfitLovelace, impliedAprPct } = item;
                const key = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
                const nativeAssets = streamNativeAssets(s);
                const isMine = Boolean(pkh && s.datum.schedule.beneficiary.hash === pkh);
                const expired =
                  s.datum.buyout !== null &&
                  s.datum.buyout.deadline !== null &&
                  nowMs > s.datum.buyout.deadline;

                return (
                  <tr key={key}>
                    <td>
                      <a
                        href={`${cardanoscanBase(network)}/transaction/${s.utxo.input.txHash}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mono"
                        style={{ color: "#38bdf8", textDecoration: "none" }}
                      >
                        {shortHash(s.utxo.input.txHash, 8, 6)}#{s.utxo.input.outputIndex}
                      </a>
                    </td>
                    <td className="mono" style={{ fontWeight: 700 }}>
                      {fmtAda(s.lovelace)} ADA
                      <div style={{ fontSize: 10, color: "#6ee7b7", fontWeight: 600 }}>
                        {tr("100% Solvency Verified", "Solvencia 100% Verificada")}
                      </div>
                      {nativeAssets.map((na) => (
                        <div key={`${na.policyId}${na.assetName}`} style={{ fontSize: 11, color: "#34d399" }}>
                          + {na.inUtxo.toString()} {na.label}
                        </div>
                      ))}
                    </td>
                    <td className="mono" style={{ fontWeight: 700 }}>
                      {item.isAdaAsk ? <>{fmtAda(ask)} ADA</> : <>{ask.toString()} {(() => { const a = (s.datum.buyout!.askPolicy + s.datum.buyout!.askName); return a ? (s.datum.buyout!.askName ? (()=>{ try { return Buffer.from(s.datum.buyout!.askName, "hex").toString("utf8").replace(/[^\x20-\x7E]/g, "") || (s.datum.buyout!.askPolicy.slice(0,8)+"..."); } catch { return s.datum.buyout!.askPolicy.slice(0,8)+"..."; } })() : s.datum.buyout!.askPolicy.slice(0,8)+"...") : "token"; })()}</>}
                    </td>
                    <td>
                      {item.isAdaAsk ? <span className="lv-pill lv-pill-indigo">{discountPct.toFixed(1)}%</span> : <span className="lv-pill">?</span>}
                    </td>
                    <td className="mono" style={{ color: netProfitLovelace >= 0n ? "#34d399" : "#fda4af", fontWeight: 700 }}>
                      {item.isAdaAsk ? <>{netProfitLovelace >= 0n ? "+" : ""}{fmtAda(netProfitLovelace)} ADA</> : <span style={{ color: "var(--text-muted)" }}>?</span>}
                    </td>
                    <td>
                      {item.isAdaAsk ? <span className="lv-pill lv-pill-emerald mono">{impliedAprPct.toFixed(1)}% APR</span> : <span className="lv-pill">{tr("Token ask", "Pago en token")}</span>}
                    </td>
                    <td>{fmtRelative(s.datum.schedule.endTime, nowMs)}</td>
                    <td style={{ textAlign: "right" }}>
                      {isMine ? (
                        <span className="lv-pill">{tr("Your Listing", "Tu Oferta")}</span>
                      ) : expired ? (
                        <span className="lv-pill lv-pill-rose">{tr("Expired", "Expirado")}</span>
                      ) : (
                        <button
                          className="lv-btn lv-btn-primary"
                          disabled={busy || !walletConnected || !contract}
                          onClick={() => setSelected(s)}
                        >
                          {tr("Buy Stream Now", "Comprar Stream")}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Confirmation Modal (zero window.prompt) */}
      {selected && contract && (() => {
        const ask = selected.datum.buyout!.askAmount;
        const split = computeBuyoutSplit(ask, buyoutFeeBps);
        const y = calcImpliedYield({
          remainingLovelace: selected.lovelace,
          askLovelace: ask,
          endTimeMs: selected.datum.schedule.endTime,
          nowMs,
        });
        return (
          <div className="lv-modal-backdrop" onClick={() => setSelected(null)}>
            <div className="lv-modal" onClick={(e) => e.stopPropagation()}>
              <h3 style={{ marginTop: 0 }}>
                {tr("Confirm Atomic Factoring Buyout", "Confirmar Compra Atómica de Factoring")}
              </h3>
              <p style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                {tr(
                  "Seller and protocol fee collector addresses are auto-resolved from on-chain datum & settings.",
                  "Las direcciones del vendedor y del cobrador de comisiones se resuelven automáticamente desde el datum y settings on-chain.",
                )}
              </p>
              <div className="lv-divider" />
              <div className="lv-grid-2">
                <div>
                  <div className="lv-label">{tr("You Pay (Ask Price)", "Pagás (Precio Pedido)")}</div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800 }}>{fmtAda(ask)} ADA</div>
                </div>
                <div>
                  <div className="lv-label">{tr("You Receive (Locked Stream)", "Recibís (Stream Bloqueado)")}</div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: "#34d399" }}>
                    {fmtAda(selected.lovelace)} ADA
                  </div>
                </div>
                <div>
                  <div className="lv-label">{tr("Seller Net Payout", "Pago Neto Vendedor")}</div>
                  <div className="mono">{fmtAda(split.sellerNet)} ADA</div>
                </div>
                <div>
                  <div className="lv-label">{tr("Protocol Fee", "Comisión Protocolo")}</div>
                  <div className="mono">{fmtAda(split.fee)} ADA</div>
                </div>
              </div>
              <div className="lv-banner lv-banner-success" style={{ marginTop: 14 }}>
                {tr(
                  `Fixed Yield: ${y.impliedAprPct.toFixed(1)}% Gross APR (~${y.netSpreadAprPct.toFixed(1)}% net spread over 3% staking) · Profit: +${fmtAda(y.netProfitLovelace)} ADA (${fmtRelative(selected.datum.schedule.endTime, nowMs)})`,
                  `Rendimiento Fijo: ${y.impliedAprPct.toFixed(1)}% APR Bruto (~${y.netSpreadAprPct.toFixed(1)}% spread neto sobre 3% staking) · Ganancia: +${fmtAda(y.netProfitLovelace)} ADA (${fmtRelative(selected.datum.schedule.endTime, nowMs)})`,
                )}
              </div>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 16 }}>
                <button className="lv-btn lv-btn-secondary" onClick={() => setSelected(null)}>
                  {tr("Cancel", "Cancelar")}
                </button>
                <button
                  className="lv-btn lv-btn-primary"
                  disabled={busy}
                  onClick={() => {
                    const target = selected;
                    setSelected(null);
                    onExecuteTx(tr("Buyout Stream", "Comprar Stream"), () =>
                      contract.buyoutStream({ streamUtxo: target.utxo }),
                    );
                  }}
                >
                  {tr("Sign & Execute Buyout", "Firmar y Comprar")}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
