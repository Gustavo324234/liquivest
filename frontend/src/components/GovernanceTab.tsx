import { useState } from "react";
import type { BrowserWallet } from "@meshsdk/core";
import {
  type GiftCardProvider,
  launchSettings,
  type LiquiVestContract,
  type ProtocolSettings,
  type SettingsDeployment,
  type SettingsState,
} from "liquivest-off-chain";
import type { Lang } from "../i18n.tsx";
import { cardanoscanBase, shortHash } from "../utils.ts";

type Props = {
  lang: Lang;
  network: "preprod" | "preview" | "mainnet";
  provider: GiftCardProvider;
  wallet: BrowserWallet | null;
  contract: LiquiVestContract | null;
  settingsClient: ProtocolSettings | null;
  deployment: SettingsDeployment | null;
  settingsState: SettingsState | null;
  pkh: string;
  busy: boolean;
  onDeploymentChange: (d: SettingsDeployment) => void;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
};

export function GovernanceTab({
  lang,
  network,
  provider,
  wallet,
  contract,
  settingsClient,
  deployment,
  settingsState,
  pkh,
  busy,
  onDeploymentChange,
  onExecuteTx,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const [feeBps, setFeeBps] = useState(
    String(settingsState?.current.buyoutFeeBps ?? 30),
  );
  const [collector, setCollector] = useState(
    settingsState?.current.feeCollector ?? "",
  );
  const [maxValidityMs, setMaxValidityMs] = useState(
    String(settingsState?.current.maxValidityMs ?? 600000),
  );
  const [paused, setPaused] = useState(
    settingsState?.current.paused ?? false,
  );

  const scan = cardanoscanBase(network);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* On-Chain Cryptographic Proofs */}
      <div className="lv-card">
        <h2 className="lv-card-title" style={{ marginBottom: 12 }}>
          {tr("Verified On-Chain Protocol Proofs", "Pruebas Criptográficas Verificadas On-Chain")}
        </h2>
        <div className="lv-table-wrap">
          <table className="lv-table">
            <tbody>
              <tr>
                <td style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                  {tr("LiquiVest Stream Script Hash (Plutus V3)", "Stream Script Hash (Plutus V3)")}
                </td>
                <td className="mono">
                  {contract ? (
                    <a
                      href={`${scan}/script/${contract.streamScriptHash}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "#38bdf8" }}
                    >
                      {contract.streamScriptHash}
                    </a>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
              <tr>
                <td style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                  {tr("Settings Policy ID (CIP-31 Reference)", "Settings Policy ID (Referencia CIP-31)")}
                </td>
                <td className="mono">
                  {settingsClient ? (
                    <a
                      href={`${scan}/tokenPolicy/${settingsClient.ref.policyId}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "#38bdf8" }}
                    >
                      {settingsClient.ref.policyId}
                    </a>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
              <tr>
                <td style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                  {tr("Settings Script Address", "Dirección Settings Script")}
                </td>
                <td className="mono">
                  {settingsClient ? (
                    <a
                      href={`${scan}/address/${settingsClient.ref.address}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "#38bdf8" }}
                    >
                      {shortHash(settingsClient.ref.address, 18, 12)}
                    </a>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
              <tr>
                <td style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                  {tr("Non-Custodial Pause Guarantee", "Garantía No-Custodial")}
                </td>
                <td>
                  <span className="lv-pill lv-pill-emerald">
                    {tr(
                      "Pause only blocks ListForBuyout / BuyoutStream / AcceptOffer. Claim, Cancel, Revoke & SplitStream NEVER pause.",
                      "La pausa solo bloquea ListForBuyout / BuyoutStream / AcceptOffer. Claim, Cancel, Revoke y SplitStream NUNCA se pausan.",
                    )}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* ProtocolSettings Admin */}
      <div className="lv-card">
        <div className="lv-card-header">
          <h2 className="lv-card-title">
            {tr("ProtocolSettings Governance (CIP-31)", "Gobernanza ProtocolSettings (CIP-31)")}
          </h2>
          {!deployment && wallet && pkh && (
            <button
              className="lv-btn lv-btn-primary"
              disabled={busy}
              onClick={() =>
                onExecuteTx(tr("Initialize Settings", "Inicializar Settings"), async () => {
                  const res = await launchSettings({
                    provider,
                    wallet,
                    network,
                    paused: false,
                    buyoutFeeBps: 30,
                    feeCollector: pkh,
                    maxValidityMs: 600_000,
                  });
                  onDeploymentChange(res.deployment);
                  return res.built;
                })
              }
            >
              {tr("Launch New Settings NFT", "Lanzar Nuevo Settings NFT")}
            </button>
          )}
        </div>

        {settingsState && (
          <div className="lv-grid-3" style={{ marginBottom: 16 }}>
            <div className="lv-kpi-card">
              <div className="lv-kpi-label">{tr("Current Status", "Estado Actual")}</div>
              <div className="lv-kpi-value" style={{ fontSize: 18 }}>
                {settingsState.current.paused ? "PAUSED" : "LIVE"}
              </div>
            </div>
            <div className="lv-kpi-card">
              <div className="lv-kpi-label">{tr("Buyout Fee", "Comisión Buyout")}</div>
              <div className="lv-kpi-value mono" style={{ fontSize: 18 }}>
                {(settingsState.current.buyoutFeeBps / 100).toFixed(2)}% ({settingsState.current.buyoutFeeBps} bps)
              </div>
            </div>
            <div className="lv-kpi-card">
              <div className="lv-kpi-label">{tr("Pending Proposal", "Propuesta Pendiente")}</div>
              <div className="lv-kpi-value" style={{ fontSize: 16 }}>
                {settingsState.pending ? tr("Active", "Activa") : tr("None", "Ninguna")}
              </div>
            </div>
          </div>
        )}

        <div className="lv-grid-3">
          <div>
            <label className="lv-label">{tr("Buyout Fee (bps, max 500)", "Comisión (bps, máx 500)")}</label>
            <input
              className="lv-input mono"
              type="number"
              min="0"
              max="500"
              value={feeBps}
              onChange={(e) => setFeeBps(e.target.value)}
            />
          </div>
          <div>
            <label className="lv-label">{tr("Fee Collector KeyHash", "KeyHash Cobrador")}</label>
            <input
              className="lv-input mono"
              value={collector}
              onChange={(e) => setCollector(e.target.value)}
            />
          </div>
          <div>
            <label className="lv-label">{tr("Max Revoke Window (ms)", "Ventana Máx Revoke (ms)")}</label>
            <input
              className="lv-input mono"
              type="number"
              value={maxValidityMs}
              onChange={(e) => setMaxValidityMs(e.target.value)}
            />
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 14 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={paused}
              onChange={(e) => setPaused(e.target.checked)}
            />
            {tr("Pause Secondary Market", "Pausar Mercado Secundario")}
          </label>
          <button
            className="lv-btn lv-btn-secondary"
            disabled={busy || !wallet || !settingsClient}
            onClick={() =>
              settingsClient &&
              onExecuteTx(tr("Propose Params", "Proponer Parámetros"), () =>
                settingsClient.proposeParams({
                  paused,
                  buyoutFeeBps: Number(feeBps) || 30,
                  feeCollector: collector.trim() || pkh,
                  maxValidityMs: Number(maxValidityMs) || 600_000,
                }),
              )
            }
          >
            {tr("Propose Update", "Proponer Cambio")}
          </button>
          <button
            className="lv-btn lv-btn-primary"
            disabled={busy || !wallet || !settingsClient || !settingsState?.pending}
            onClick={() =>
              settingsClient &&
              onExecuteTx(tr("Apply Pending", "Aplicar Pendiente"), () =>
                settingsClient.apply(),
              )
            }
          >
            {tr("Apply Pending", "Aplicar Pendiente")}
          </button>
        </div>
      </div>
    </div>
  );
}
