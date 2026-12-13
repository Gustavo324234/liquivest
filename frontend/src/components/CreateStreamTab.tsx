import { useState } from "react";
import type { CreateStreamParams, LiquiVestContract } from "liquivest-off-chain";
import type { Lang } from "../i18n.tsx";
import { hexToAscii, SAMPLE_TEST_BENEFICIARIES } from "../utils.ts";

export type WalletAssetOption = {
  unit: string;
  policyId: string;
  assetName: string;
  label: string;
  quantity: string;
};

type PayrollRow = {
  beneficiary: string;
  amountAda: string;
  tokenUnit: string;
  tokenQty: string;
  durationDays: string;
  revocable: boolean;
};

type Props = {
  lang: Lang;
  contract: LiquiVestContract | null;
  walletAddress: string;
  walletAssets: WalletAssetOption[];
  walletConnected: boolean;
  busy: boolean;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
};

export function CreateStreamTab({
  lang,
  contract,
  walletAddress,
  walletAssets,
  walletConnected,
  busy,
  onExecuteTx,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const [mode, setMode] = useState<"single" | "batch">("single");

  // Single stream state
  const [benAddr, setBenAddr] = useState("");
  const [amountAda, setAmountAda] = useState("25");
  const [selectedTokenUnit, setSelectedTokenUnit] = useState("");
  const [tokenQty, setTokenQty] = useState("100");
  const [durationVal, setDurationVal] = useState("10");
  const [durationUnit, setDurationUnit] = useState<"minutes" | "days">("days");
  const [revocable, setRevocable] = useState(true);
  const [preserveStake, setPreserveStake] = useState(true);

  // Batch payroll rows
  const [rows, setRows] = useState<PayrollRow[]>([
    {
      beneficiary: "",
      amountAda: "20",
      tokenUnit: "",
      tokenQty: "0",
      durationDays: "10",
      revocable: true,
    },
    {
      beneficiary: "",
      amountAda: "30",
      tokenUnit: "",
      tokenQty: "0",
      durationDays: "10",
      revocable: false,
    },
  ]);

  function loadSamplePayroll() {
    const tusdm = walletAssets.find((a) => hexToAscii(a.assetName) === "tUSDM");
    setRows([
      {
        beneficiary: walletAddress || SAMPLE_TEST_BENEFICIARIES[0],
        amountAda: "30",
        tokenUnit: "",
        tokenQty: "0",
        durationDays: "10",
        revocable: true,
      },
      {
        beneficiary: SAMPLE_TEST_BENEFICIARIES[0],
        amountAda: "40",
        tokenUnit: "",
        tokenQty: "0",
        durationDays: "10",
        revocable: false,
      },
      {
        beneficiary: SAMPLE_TEST_BENEFICIARIES[1],
        amountAda: "25",
        tokenUnit: tusdm?.unit ?? "",
        tokenQty: tusdm ? "500" : "0",
        durationDays: "14",
        revocable: false,
      },
    ]);
  }

  function buildItem(r: {
    beneficiary: string;
    amountAda: string;
    tokenUnit: string;
    tokenQty: string;
    durationMs: number;
    revocable: boolean;
  }): CreateStreamParams {
    const now = Date.now();
    const adaLov = BigInt(Math.round((Number(r.amountAda) || 0) * 1_000_000));
    const tQty = BigInt(Math.floor(Number(r.tokenQty) || 0));
    const token = walletAssets.find((a) => a.unit === r.tokenUnit);
    const assets =
      token && tQty > 0n
        ? [
            { policyId: "", assetName: "", quantity: adaLov },
            { policyId: token.policyId, assetName: token.assetName, quantity: tQty },
          ]
        : undefined;
    return {
      beneficiaryAddress: r.beneficiary.trim(),
      amountLovelace: assets ? undefined : adaLov,
      assets,
      startTimeMs: now,
      endTimeMs: now + r.durationMs,
      revocable: r.revocable,
      preserveCallerStake: preserveStake,
    };
  }

  return (
    <div className="lv-card">
      <div className="lv-card-header">
        <div>
          <h2 className="lv-card-title">
            {tr("Originate Vesting Stream & eUTxO Batch Payroll", "Originar Stream y Nómina en Lote eUTxO")}
          </h2>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-secondary)" }}>
            {tr(
              "Stream ADA or native tokens (tUSDM) with optional StakeCredential preservation and atomic multi-output batching.",
              "Streameá ADA o tokens nativos (tUSDM) preservando StakeCredential o pagando múltiples empleados en 1 sola transacción.",
            )}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            className={`lv-btn ${mode === "single" ? "lv-btn-primary" : "lv-btn-secondary"}`}
            onClick={() => setMode("single")}
          >
            {tr("Single Stream", "Stream Individual")}
          </button>
          <button
            className={`lv-btn ${mode === "batch" ? "lv-btn-primary" : "lv-btn-secondary"}`}
            onClick={() => setMode("batch")}
          >
            {tr("Batch eUTxO Payroll", "Nómina en Lote (1 Tx)")}
          </button>
        </div>
      </div>

      {mode === "single" ? (
        <div className="lv-grid-2">
          <div>
            <label className="lv-label">{tr("Beneficiary Address (addr_test1...)", "Dirección Beneficiaria")}</label>
            <input
              className="lv-input mono"
              placeholder="addr_test1..."
              value={benAddr}
              onChange={(e) => setBenAddr(e.target.value)}
            />
          </div>
          <div>
            <label className="lv-label">{tr("ADA Amount (min 1.5 ADA)", "Monto en ADA (mín 1.5)")}</label>
            <input
              className="lv-input mono"
              type="number"
              min="2"
              step="1"
              value={amountAda}
              onChange={(e) => setAmountAda(e.target.value)}
            />
          </div>

          <div>
            <label className="lv-label">{tr("Optional Native Token (e.g. tUSDM)", "Token Nativo Opcional (ej. tUSDM)")}</label>
            <select
              className="lv-select"
              value={selectedTokenUnit}
              onChange={(e) => setSelectedTokenUnit(e.target.value)}
            >
              <option value="">{tr("ADA only (no extra token)", "Solo ADA")}</option>
              {walletAssets.map((a) => (
                <option key={a.unit} value={a.unit}>
                  {a.label} (bal: {a.quantity})
                </option>
              ))}
            </select>
          </div>
          {selectedTokenUnit && (
            <div>
              <label className="lv-label">{tr("Token Quantity", "Cantidad de Token")}</label>
              <input
                className="lv-input mono"
                type="number"
                min="1"
                value={tokenQty}
                onChange={(e) => setTokenQty(e.target.value)}
              />
            </div>
          )}

          <div>
            <label className="lv-label">{tr("Vesting Duration", "Duración del Vesting")}</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="lv-input mono"
                type="number"
                min="1"
                value={durationVal}
                onChange={(e) => setDurationVal(e.target.value)}
              />
              <select
                className="lv-select"
                style={{ width: 130 }}
                value={durationUnit}
                onChange={(e) => setDurationUnit(e.target.value as "minutes" | "days")}
              >
                <option value="days">{tr("Days", "Días")}</option>
                <option value="minutes">{tr("Minutes", "Minutos")}</option>
              </select>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={revocable}
                onChange={(e) => setRevocable(e.target.checked)}
              />
              {tr("Revocable Escrow (Fair Clawback enabled)", "Escrow Revocable (Revocación Justa)")}
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={preserveStake}
                onChange={(e) => setPreserveStake(e.target.checked)}
              />
              {tr("Preserve Treasury StakeCredential (earn ADA staking)", "Preservar StakeCredential (ganar staking)")}
            </label>
          </div>

          <div style={{ gridColumn: "1 / -1", marginTop: 8 }}>
            <button
              className="lv-btn lv-btn-primary"
              disabled={busy || !walletConnected || !contract || !benAddr.trim()}
              onClick={() => {
                if (!contract) return;
                const durMs =
                  (Number(durationVal) || 1) *
                  (durationUnit === "days" ? 86_400_000 : 60_000);
                onExecuteTx(tr("Create Stream", "Crear Stream"), () =>
                  contract.createStream(
                    buildItem({
                      beneficiary: benAddr,
                      amountAda,
                      tokenUnit: selectedTokenUnit,
                      tokenQty,
                      durationMs: durMs,
                      revocable,
                    }),
                  ),
                );
              }}
            >
              {tr("Create Vesting Stream", "Crear Stream de Vesting")}
            </button>
          </div>
        </div>
      ) : (
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
            <button className="lv-btn lv-btn-secondary" onClick={loadSamplePayroll}>
              {tr("Load Sample 3-Team Payroll", "Cargar Nómina Ejemplo (3 Equipos)")}
            </button>
            <button
              className="lv-btn lv-btn-secondary"
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    beneficiary: "",
                    amountAda: "15",
                    tokenUnit: "",
                    tokenQty: "0",
                    durationDays: "10",
                    revocable: false,
                  },
                ])
              }
            >
              + {tr("Add Recipient Row", "Agregar Fila")}
            </button>
          </div>

          <div className="lv-table-wrap">
            <table className="lv-table">
              <thead>
                <tr>
                  <th>{tr("Beneficiary", "Beneficiario")}</th>
                  <th>ADA</th>
                  <th>{tr("Extra Token", "Token Extra")}</th>
                  <th>{tr("Qty", "Cant.")}</th>
                  <th>{tr("Days", "Días")}</th>
                  <th>{tr("Revocable", "Revocable")}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, idx) => (
                  <tr key={idx}>
                    <td style={{ minWidth: 220 }}>
                      <input
                        className="lv-input mono"
                        placeholder="addr_test1..."
                        value={r.beneficiary}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, beneficiary: e.target.value } : x)),
                          )
                        }
                      />
                    </td>
                    <td style={{ width: 95 }}>
                      <input
                        className="lv-input mono"
                        type="number"
                        min="2"
                        value={r.amountAda}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, amountAda: e.target.value } : x)),
                          )
                        }
                      />
                    </td>
                    <td style={{ minWidth: 130 }}>
                      <select
                        className="lv-select"
                        value={r.tokenUnit}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, tokenUnit: e.target.value } : x)),
                          )
                        }
                      >
                        <option value="">—</option>
                        {walletAssets.map((a) => (
                          <option key={a.unit} value={a.unit}>
                            {a.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td style={{ width: 90 }}>
                      <input
                        className="lv-input mono"
                        type="number"
                        min="0"
                        disabled={!r.tokenUnit}
                        value={r.tokenQty}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, tokenQty: e.target.value } : x)),
                          )
                        }
                      />
                    </td>
                    <td style={{ width: 80 }}>
                      <input
                        className="lv-input mono"
                        type="number"
                        min="1"
                        value={r.durationDays}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, durationDays: e.target.value } : x)),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        checked={r.revocable}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, revocable: e.target.checked } : x)),
                          )
                        }
                      />
                    </td>
                    <td>
                      {rows.length > 1 && (
                        <button
                          className="lv-btn lv-btn-danger"
                          onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={preserveStake}
                onChange={(e) => setPreserveStake(e.target.checked)}
              />
              {tr("Preserve Treasury StakeCredential on all UTxOs", "Preservar StakeCredential en todos los UTxOs")}
            </label>
            <button
              className="lv-btn lv-btn-primary"
              disabled={busy || !walletConnected || !contract || rows.some((r) => !r.beneficiary.trim())}
              onClick={() => {
                if (!contract) return;
                const items = rows.map((r) =>
                  buildItem({
                    beneficiary: r.beneficiary,
                    amountAda: r.amountAda,
                    tokenUnit: r.tokenUnit,
                    tokenQty: r.tokenQty,
                    durationMs: (Number(r.durationDays) || 1) * 86_400_000,
                    revocable: r.revocable,
                  }),
                );
                onExecuteTx(tr("Batch Payroll", "Nómina en Lote"), () =>
                  contract.createBatchStreams(items),
                );
              }}
            >
              {tr(`Deploy ${rows.length} Streams in 1 Atomic Tx`, `Crear ${rows.length} Streams en 1 Tx`)}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
