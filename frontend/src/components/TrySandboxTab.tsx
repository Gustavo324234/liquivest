import { useMemo, useState } from "react";
import type { BrowserWallet, UTxO } from "@meshsdk/core";
import { cst } from "@meshsdk/core";
import {
  buildAddressFromCredentials,
  verifySettlementTx,
  type DecodedStream,
  type GiftCardProvider,
  type OutRef,
  type VerifiedSettlement,
} from "liquivest-off-chain";

import {
  callDemoFund,
  callDemoSettle,
  callDemoStream,
  type DemoFundResult,
  type DemoStreamResult,
} from "../demo.ts";
import type { Lang } from "../i18n.tsx";
import { assertNoOwnInputs } from "../settlement-guards.ts";
import { cardanoscanBase, fmtAda, shortHash } from "../utils.ts";

type Props = {
  lang: Lang;
  network: "preprod" | "mainnet";
  demoEnabled: boolean;
  apiBase: string;
  wallet: BrowserWallet | null;
  provider: GiftCardProvider | null;
  address: string;
  pkh: string;
  streams: DecodedStream[];
  buyoutFeeBps: number;
  feeCollectorAddress: string;
  busy: boolean;
  onRefresh: () => Promise<void> | void;
  onJumpToStreams: () => void;
  onStatus: (msg: string, kind: "info" | "ok" | "error") => void;
};

type VerifiedOffer = {
  streamKey: string;
  txHash: string;
  txCbor: string;
  verified: VerifiedSettlement;
};

function refKey(ref: OutRef): string {
  return `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
}

function findLockerReturnAddress(
  txCbor: string,
  lockerHash: string,
  fallback: string,
): string {
  try {
    const tx = cst.Transaction.fromCbor(cst.TxCBOR(txCbor));
    const lower = lockerHash.toLowerCase();
    for (const out of tx.body().outputs()) {
      const addr = out.address().toBech32();
      const props = out.address().getProps();
      const cred = props.paymentPart?.hash?.toString().toLowerCase();
      if (cred === lower && addr) {
        return addr;
      }
    }
  } catch {
    // Fall back to reconstructed enterprise address.
  }
  return fallback;
}

export function TrySandboxTab({
  lang,
  network,
  demoEnabled,
  apiBase,
  wallet,
  provider,
  address,
  pkh,
  streams,
  buyoutFeeBps,
  feeCollectorAddress,
  busy,
  onRefresh,
  onJumpToStreams,
  onStatus,
}: Props) {
  // Hard guard: never render on Mainnet or when the server disables demo mode.
  if (network !== "preprod" || !demoEnabled) {
    return null;
  }

  const tr = (en: string, es: string) => (lang === "es" ? es : en);
  const scan = cardanoscanBase("preprod");

  const [stepBusy, setStepBusy] = useState<string | null>(null);
  const [fundResult, setFundResult] = useState<DemoFundResult | null>(null);
  const [streamResult, setStreamResult] = useState<DemoStreamResult | null>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [settleAdaInput, setSettleAdaInput] = useState("");
  const [verifiedOffer, setVerifiedOffer] = useState<VerifiedOffer | null>(null);
  const [settledTxHash, setSettledTxHash] = useState("");

  const myBeneficiaryStreams = useMemo(
    () =>
      pkh
        ? streams.filter((s) => s.datum.schedule.beneficiary.hash === pkh)
        : [],
    [streams, pkh],
  );

  const hasConfirmedStream = useMemo(
    () => myBeneficiaryStreams.some((s) => !s.datum.revocable),
    [myBeneficiaryStreams],
  );

  const activeStreamKey = useMemo(() => {
    if (selectedKey && myBeneficiaryStreams.some((s) => refKey(s.utxo.input) === selectedKey)) {
      return selectedKey;
    }
    if (streamResult) {
      const k = refKey(streamResult.streamRef);
      if (myBeneficiaryStreams.some((s) => refKey(s.utxo.input) === k)) return k;
    }
    return myBeneficiaryStreams[0] ? refKey(myBeneficiaryStreams[0].utxo.input) : "";
  }, [selectedKey, streamResult, myBeneficiaryStreams]);

  const activeStream = useMemo(
    () => myBeneficiaryStreams.find((s) => refKey(s.utxo.input) === activeStreamKey) ?? null,
    [myBeneficiaryStreams, activeStreamKey],
  );

  const actionLocked = busy || stepBusy !== null || !wallet || !address;

  async function handleFund() {
    if (!wallet || !address) return;
    setStepBusy("fund");
    try {
      const res = await callDemoFund({ apiBase, network, wallet, address });
      setFundResult(res);
      onStatus(
        tr(
          `Funded 20 tADA + 5 tADA collateral + ${res.tokenQuantity ?? "1000"} tUSDM.`,
          `Fondeado: 20 tADA + 5 tADA colateral + ${res.tokenQuantity ?? "1000"} tUSDM.`,
        ),
        "ok",
      );
      await onRefresh();
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStepBusy(null);
    }
  }

  async function handleCreateStream() {
    if (!wallet || !address) return;
    setStepBusy("stream");
    try {
      const res = await callDemoStream({ apiBase, network, wallet, address });
      setStreamResult(res);
      setSelectedKey(refKey(res.streamRef));
      setVerifiedOffer(null);
      setSettledTxHash("");
      onStatus(
        tr(
          `Demo 10 tADA stream created (${shortHash(res.streamRef.txHash, 8, 6)}#${res.streamRef.outputIndex}).`,
          `Stream demo de 10 tADA creado (${shortHash(res.streamRef.txHash, 8, 6)}#${res.streamRef.outputIndex}).`,
        ),
        "ok",
      );
      await onRefresh();
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStepBusy(null);
    }
  }

  async function handleRequestDemoSettle() {
    if (!wallet || !provider || !address || !activeStream) return;
    if (!feeCollectorAddress) {
      onStatus(
        tr(
          "Protocol settings not loaded; cannot verify the settlement transaction.",
          "Los parámetros del protocolo no están cargados; no se puede verificar la liquidación.",
        ),
        "error",
      );
      return;
    }

    setStepBusy("settle-request");
    setVerifiedOffer(null);
    try {
      const parsedAda = settleAdaInput.trim() ? Number(settleAdaInput) : NaN;
      const settleAmountParam =
        Number.isFinite(parsedAda) && parsedAda > 0
          ? String(Math.round(parsedAda * 1_000_000))
          : undefined;

      const offer = await callDemoSettle({
        apiBase,
        network,
        wallet,
        address,
        streamRef: activeStream.utxo.input,
        settleAmount: settleAmountParam,
      });

      const reconstructedLocker = buildAddressFromCredentials(
        activeStream.datum.schedule.locker,
        null,
        0,
      );
      const lockerAddress = findLockerReturnAddress(
        offer.txCbor,
        activeStream.datum.schedule.locker.hash,
        reconstructedLocker,
      );

      const verified = await verifySettlementTx({
        txCbor: offer.txCbor,
        streamUtxo: activeStream.utxo,
        settleAmount: BigInt(offer.settleAmount),
        feeCollectorAddress,
        buyoutFeeBps,
        cosignerRole: "beneficiary",
        networkId: 0,
        lockerAddress,
        resolve: async (refs) => {
          const uniq = new Map(refs.map((r) => [refKey(r), r]));
          const out = [];
          for (const ref of uniq.values()) {
            const utxos: UTxO[] = await provider.fetchUTxOs(ref.txHash);
            const match = utxos.find(
              (u) =>
                u.input.txHash.toLowerCase() === ref.txHash.toLowerCase() &&
                u.input.outputIndex === ref.outputIndex,
            );
            if (!match) {
              throw new Error(`UTxO not found on chain: ${ref.txHash}#${ref.outputIndex}`);
            }
            out.push({
              input: { txHash: ref.txHash, outputIndex: ref.outputIndex },
              output: match.output,
            });
          }
          return out;
        },
      });

      await assertNoOwnInputs(wallet, offer.txCbor);

      setVerifiedOffer({
        streamKey: refKey(activeStream.utxo.input),
        txHash: offer.txHash,
        txCbor: offer.txCbor,
        verified,
      });
      onStatus(
        tr(
          "Demo settlement offer verified locally. Review the payout breakdown and co-sign.",
          "Oferta demo verificada localmente. Revisá el desglose y co-firmá.",
        ),
        "ok",
      );
    } catch (err) {
      setVerifiedOffer(null);
      onStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStepBusy(null);
    }
  }

  async function handleCoSignAndSubmit() {
    if (!wallet || !verifiedOffer) return;
    setStepBusy("settle-cosign");
    try {
      await assertNoOwnInputs(wallet, verifiedOffer.txCbor);
      const signedCbor = await (
        wallet as unknown as {
          signTx: (tx: string, partialSign?: boolean) => Promise<string>;
          submitTx: (tx: string) => Promise<string>;
        }
      ).signTx(verifiedOffer.txCbor, true);
      const txHash = await (
        wallet as unknown as { submitTx: (tx: string) => Promise<string> }
      ).submitTx(signedCbor);
      setSettledTxHash(txHash);
      setVerifiedOffer(null);
      onStatus(
        tr(
          `MutualEarlySettle submitted: ${shortHash(txHash, 8, 6)}`,
          `MutualEarlySettle enviada: ${shortHash(txHash, 8, 6)}`,
        ),
        "ok",
      );
      await onRefresh();
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStepBusy(null);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <h2 className="lv-card-title">
              {tr("Preprod Sandbox Guide (5 min)", "Guía Sandbox Preprod (5 min)")}
            </h2>
            <p className="lv-muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
              {tr(
                "Test the full LiquiVest lifecycle on Preprod with test funds and an automated demo counterparty. Never available on Mainnet.",
                "Probá el ciclo completo de LiquiVest en Preprod con fondos de prueba y una contraparte demo automatizada. Nunca disponible en Mainnet.",
              )}
            </p>
          </div>
          <span className="lv-pill lv-pill-emerald">
            {tr("Preprod Only", "Solo Preprod")}
          </span>
        </div>

        {!wallet && (
          <div className="lv-banner" style={{ marginTop: 10, marginBottom: 0 }}>
            {tr(
              "Connect a Preprod wallet (networkId 0) to start the guided checklist.",
              "Conectá una wallet de Preprod (networkId 0) para iniciar la lista guiada.",
            )}
          </div>
        )}
      </div>

      {/* Step 1: Test Funds */}
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <strong>
              {tr(
                "Step 1 · Get Test Funds (tADA + Collateral + tUSDM)",
                "Paso 1 · Obtener Fondos de Prueba (tADA + Colateral + tUSDM)",
              )}
            </strong>
            <div className="lv-muted" style={{ fontSize: 13, marginTop: 4 }}>
              {tr(
                "Sends 20 tADA, a pure 5 tADA collateral UTxO, and 1,000 tUSDM to your connected Preprod wallet.",
                "Envía 20 tADA, un UTxO puro de 5 tADA para colateral y 1,000 tUSDM a tu wallet Preprod conectada.",
              )}
            </div>
          </div>
          {fundResult && (
            <span className="lv-pill lv-pill-emerald">{tr("Done", "Listo")}</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button
            className="lv-btn lv-btn-primary"
            disabled={actionLocked}
            onClick={handleFund}
          >
            {stepBusy === "fund"
              ? tr("Funding...", "Fondeando...")
              : tr("Request Test Funds", "Solicitar Fondos de Prueba")}
          </button>
          {fundResult && (
            <a
              href={`${scan}/transaction/${fundResult.txHash}`}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: "#38bdf8", fontSize: 13 }}
            >
              {shortHash(fundResult.txHash, 10, 6)} ↗
            </a>
          )}
        </div>
      </div>

      {/* Step 2: Receive Demo Stream */}
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <strong>
              {tr(
                "Step 2 · Receive a 10 tADA Demo Stream",
                "Paso 2 · Recibir un Stream Demo de 10 tADA",
              )}
            </strong>
            <div className="lv-muted" style={{ fontSize: 13, marginTop: 4 }}>
              {tr(
                "The demo counterparty locks an irrevocable 30-day 10 tADA vesting stream payable to your wallet.",
                "La contraparte demo bloquea un stream irrevocable de 10 tADA a 30 días pagadero a tu wallet.",
              )}
            </div>
          </div>
          {streamResult && (
            <span className="lv-pill lv-pill-emerald">{tr("Done", "Listo")}</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button
            className="lv-btn lv-btn-primary"
            disabled={actionLocked}
            onClick={handleCreateStream}
          >
            {stepBusy === "stream"
              ? tr("Creating...", "Creando...")
              : tr("Create Demo Stream", "Crear Stream Demo")}
          </button>
          {streamResult && (
            <a
              href={`${scan}/transaction/${streamResult.txHash}`}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: "#38bdf8", fontSize: 13 }}
            >
              {shortHash(streamResult.streamRef.txHash, 10, 6)}#{streamResult.streamRef.outputIndex} ↗
            </a>
          )}
        </div>
      </div>

      {/* Step 3: Split or Confirm */}
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <strong>
              {tr(
                "Step 3 · Confirm or Split Your Stream",
                "Paso 3 · Confirmar o Dividir tu Stream",
              )}
            </strong>
            <div className="lv-muted" style={{ fontSize: 13, marginTop: 4 }}>
              {tr(
                "Open the Streams tab to confirm receipt or split your demo stream into two independent UTxOs.",
                "Abrí la pestaña Streams para confirmar la recepción o dividir tu stream demo en dos UTxOs independientes.",
              )}
            </div>
          </div>
          {hasConfirmedStream && (
            <span className="lv-pill lv-pill-emerald">{tr("Confirmed", "Confirmado")}</span>
          )}
        </div>
        <button className="lv-btn lv-btn-secondary" onClick={onJumpToStreams}>
          {tr("Open Streams Tab", "Abrir Pestaña Streams")}
        </button>
      </div>

      {/* Step 4: MutualEarlySettle */}
      <div className="lv-card">
        <div className="lv-card-header" style={{ marginBottom: 8 }}>
          <div>
            <strong>
              {tr(
                "Step 4 · MutualEarlySettle with Demo Counterparty",
                "Paso 4 · MutualEarlySettle con Contraparte Demo",
              )}
            </strong>
            <div className="lv-muted" style={{ fontSize: 13, marginTop: 4 }}>
              {tr(
                "The demo locker partially signs an early settlement. Your browser verifies every output with verifySettlementTx before you co-sign.",
                "El locker demo firma parcialmente una liquidación anticipada. Tu navegador verifica cada salida con verifySettlementTx antes de que co-firmes.",
              )}
            </div>
          </div>
          {settledTxHash && (
            <span className="lv-pill lv-pill-emerald">{tr("Settled", "Liquidado")}</span>
          )}
        </div>

        <div className="lv-grid-2" style={{ marginBottom: 12 }}>
          <div>
            <label className="lv-label">{tr("Demo Stream", "Stream Demo")}</label>
            <select
              className="lv-select mono"
              value={activeStreamKey}
              onChange={(e) => {
                setSelectedKey(e.target.value);
                setVerifiedOffer(null);
              }}
              disabled={myBeneficiaryStreams.length === 0}
            >
              {myBeneficiaryStreams.length === 0 ? (
                <option value="">
                  {tr("No streams for this wallet yet", "Aún no hay streams para esta wallet")}
                </option>
              ) : (
                myBeneficiaryStreams.map((s) => {
                  const k = refKey(s.utxo.input);
                  return (
                    <option key={k} value={k}>
                      {shortHash(s.utxo.input.txHash, 8, 6)}#{s.utxo.input.outputIndex} ({fmtAda(s.lovelace)} ADA)
                    </option>
                  );
                })
              )}
            </select>
          </div>
          <div>
            <label className="lv-label">
              {tr("Settle Amount (ADA, optional)", "Monto a Liquidar (ADA, opcional)")}
            </label>
            <input
              className="lv-input mono"
              type="number"
              min="1"
              step="0.5"
              placeholder={tr("Default: 50% (min 5 ADA)", "Por defecto: 50% (mín 5 ADA)")}
              value={settleAdaInput}
              onChange={(e) => {
                setSettleAdaInput(e.target.value);
                setVerifiedOffer(null);
              }}
            />
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <button
            className="lv-btn lv-btn-secondary"
            disabled={actionLocked || !provider || !activeStream}
            onClick={handleRequestDemoSettle}
          >
            {stepBusy === "settle-request"
              ? tr("Verifying Offer...", "Verificando Oferta...")
              : tr("Request & Verify Demo Offer", "Solicitar y Verificar Oferta")}
          </button>

          {verifiedOffer && (
            <button
              className="lv-btn lv-btn-primary"
              disabled={actionLocked}
              onClick={handleCoSignAndSubmit}
            >
              {stepBusy === "settle-cosign"
                ? tr("Co-signing...", "Co-firmando...")
                : tr("Co-Sign & Submit", "Co-Firmar y Enviar")}
            </button>
          )}

          {settledTxHash && (
            <a
              href={`${scan}/transaction/${settledTxHash}`}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: "#38bdf8", fontSize: 13 }}
            >
              {shortHash(settledTxHash, 10, 6)} ↗
            </a>
          )}
        </div>

        {verifiedOffer && (
          <div className="lv-banner lv-banner-success" style={{ marginTop: 12, marginBottom: 0 }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>
              {tr("Verified On-Chain Breakdown", "Desglose Verificado")}
            </div>
            <div className="mono" style={{ fontSize: 12 }}>
              {tr("Settle:", "Liquidación:")} {fmtAda(verifiedOffer.verified.settleAmount)} ADA ·{" "}
              {tr("Net to You:", "Neto para Vos:")} {fmtAda(verifiedOffer.verified.sellerNet)} ADA ·{" "}
              {tr("Fee:", "Comisión:")} {fmtAda(verifiedOffer.verified.fee)} ADA ·{" "}
              {tr("Locker Savings:", "Ahorro Locker:")} {fmtAda(verifiedOffer.verified.lockerSavings)} ADA
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
