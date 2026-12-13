import { createContext, useContext, useEffect, useMemo, useState } from "react";

export type Lang = "en" | "es";

type Dict = {
  language: string;
  provider: string;
  protocol: string;
  paused: string;
  live: string;
  fee: string;
  settingsNotInitialized: string;
  connectWallet: string;
  initSettings: string;
  proposePause: string;
  proposeUnpause: string;
  applyPending: string;
  networkWarning: string;
  viewOnCardanoscan: string;
  createVestingStream: string;
  beneficiaryAddress: string;
  amountAda: string;
  durationMin: string;
  revocableEscrow: string;
  preserveStake: string;
  createStream: string;
  marketTitle: string;
  all: string;
  asPayer: string;
  asBeneficiary: string;
  listedForBuyout: string;
  refresh: string;
  extraStakePlaceholder: string;
  useConnectedStakeHash: string;
  noStreams: string;
  connectToView: string;
  vested: string;
  revocable: string;
  confirmed: string;
  forSale: (askAda: string, discountPct: string) => string;
  buyoutSplit: (seller: string, fee: string) => string;
  claimAccrued: string;
  claimAll: string;
  metricsTvl: string;
  metricsActive: string;
  metricsListed: string;
  metricsVested: string;
  confirmIrrevocable: string;
  fairRevoke: string;
  listForBuyout: string;
  cancelListing: string;
  buyStreamNow: string;
  promptBeneficiaryClawback: string;
  promptAskPrice: string;
  promptDeadlineHours: string;
  promptNewBeneficiary: string;
  promptTopUpAda: string;
  actionTopUp: string;
  topUp: string;
  invalidAddress: string;
  actionTransfer: string;
  transferBeneficiary: string;
  promptSellerAddress: string;
  promptFeeCollectorAddress: string;
  connectingWallet: string;
  connected: (wallet: string) => string;
  walletNotPreprod: string;
  buildingTx: (label: string) => string;
  awaitingSignature: (label: string) => string;
  submitted: (label: string, txHash: string) => string;
  txFailed: (label: string, err: string) => string;
  launchingSettings: string;
  settingsLaunched: (txHash: string) => string;
  actionClaim: string;
  actionConfirm: string;
  actionRevoke: string;
  actionListBuyout: string;
  actionCancelListing: string;
  actionBuyout: string;
  actionProposePause: string;
  actionProposeUnpause: string;
  actionApplySettings: string;
  actionCreateStream: string;
  claimableNow: string;
  remaining: string;
  total: string;
  gasHint: string;
  missingGas: string;
  adminTitle: string;
  adminOwner: string;
  adminNotOwner: string;
  adminFeeBps: string;
  adminFeeCollector: string;
  adminMaxValidityMs: string;
  adminPropose: string;
  adminApply: string;
  adminPending: string;
  adminApplyAfter: string;
  adminNoPending: string;
  adminBadBps: string;
  adminBadCollector: string;
  adminBadMaxValidity: string;
  errBeneficiaryRequired: string;
  errAmountPositive: string;
  errAmountMinUtxo: string;
  errDurationPositive: string;
  errInvalidSchedule: string;
  reasonListedNotEnded: string;
  reasonPaused: string;
  reasonListingExpired: string;
  reasonNotRecoverable: string;
  statusFullyVested: string;
  statusActive: string;
  statusExpiredListing: string;
  statusListed: string;
  statusRecoverable: string;
  statusPausedBlocked: string;
  starts: string;
  ends: string;
  recovery: string;
  deadline: string;
  noDeadline: string;
  reasonAskMin: string;
  reasonSellerNetMin: string;
  reasonDeadlineFuture: string;
  actionImpact: string;
  actionCancelStream: string;
  cancelAfterRecovery: string;
};

const en: Dict = {
  language: "Language",
  provider: "Provider",
  protocol: "Protocol",
  paused: "PAUSED",
  live: "LIVE",
  fee: "Fee",
  settingsNotInitialized: "Settings: not initialized",
  connectWallet: "Connect Wallet",
  initSettings: "Init Settings",
  proposePause: "Propose Pause",
  proposeUnpause: "Propose Unpause",
  applyPending: "Apply Pending",
  networkWarning: "Connected wallet is not on Cardano Preprod (networkId !== 0). Please switch to Preprod.",
  viewOnCardanoscan: "View on Cardanoscan",
  createVestingStream: "Create Vesting Stream",
  beneficiaryAddress: "Beneficiary Address (Preprod)",
  amountAda: "Amount (ADA)",
  durationMin: "Duration (min)",
  revocableEscrow: "Revocable (Escrow / Fair Clawback)",
  preserveStake: "Preserve Treasury StakeCredential",
  createStream: "Create Stream",
  marketTitle: "On-Chain Streams & Factoring Market",
  all: "All",
  asPayer: "As Payer",
  asBeneficiary: "As Beneficiary",
  listedForBuyout: "Listed for Buyout",
  refresh: "Refresh",
  extraStakePlaceholder: "Extra stake key hash to watch (payer treasury stake)",
  useConnectedStakeHash: "Use connected stake hash",
  noStreams: "No active streams found.",
  connectToView: "Connect wallet and initialize Settings to view streams.",
  vested: "vested",
  revocable: "Revocable",
  confirmed: "Confirmed",
  forSale: (askAda, discountPct) => "For Sale @ " + askAda + " ADA (" + discountPct + "% discount)",
  buyoutSplit: (seller, fee) => "Buyout split: Seller " + seller + " ADA | Protocol Fee " + fee + " ADA",
  claimAccrued: "Claim Accrued",
  claimAll: "Claim All",
  metricsTvl: "Total Value Locked",
  metricsActive: "Active Streams",
  metricsListed: "For Sale",
  metricsVested: "Vested Now",
  confirmIrrevocable: "Confirm Irrevocable",
  fairRevoke: "Fair Revoke",
  listForBuyout: "List for Buyout",
  cancelListing: "Cancel Listing",
  buyStreamNow: "Buy Stream Now",
  promptBeneficiaryClawback: "Beneficiary address for Fair Clawback payout:",
  promptAskPrice: "Ask price in ADA (min 5):",
  promptDeadlineHours: "Offer validity in hours (empty = no expiry):",
  promptNewBeneficiary: "New beneficiary address (free transfer, no sale):",
  promptTopUpAda: "ADA to add to the stream:",
  actionTopUp: "Top up stream",
  topUp: "Top up",
  invalidAddress: "Invalid address (a key-based address is required)",
  actionTransfer: "Transfer beneficiary",
  transferBeneficiary: "Transfer",
  promptSellerAddress: "Seller address:",
  promptFeeCollectorAddress: "Fee collector address:",
  connectingWallet: "Connecting wallet...",
  connected: (wallet) => "Connected " + wallet + " (Preprod)",
  walletNotPreprod: "Warning: Wallet is not on Preprod (networkId !== 0)",
  buildingTx: (label) => label + ": building transaction...",
  awaitingSignature: (label) => label + ": awaiting CIP-30 signature...",
  submitted: (label, txHash) => label + ": submitted " + txHash.slice(0, 12) + "...",
  txFailed: (label, err) => label + " failed: " + err,
  launchingSettings: "Launching ProtocolSettings (30 bps)...",
  settingsLaunched: (txHash) => "Settings launched: " + txHash,
  actionClaim: "Claim",
  actionConfirm: "Confirm",
  actionRevoke: "Revoke",
  actionListBuyout: "List for Buyout",
  actionCancelListing: "Cancel Listing",
  actionBuyout: "Buyout Stream",
  actionProposePause: "Propose Pause",
  actionProposeUnpause: "Propose Unpause",
  actionApplySettings: "Apply Settings",
  actionCreateStream: "Create Stream",
  claimableNow: "Claimable now",
  remaining: "Remaining in stream",
  total: "Total",
  gasHint: "Claims require a small ADA balance in your wallet for network fee + collateral (Plutus).",
  missingGas: "Your wallet doesn't have enough ADA to pay the transaction fee/collateral. The stream funds are locked in the contract and can't be used as collateral. Send 5-10 tADA to this wallet and try again.",
  adminTitle: "Protocol Governance",
  adminOwner: "Owner",
  adminNotOwner: "Only the settings auth key can propose or apply changes.",
  adminFeeBps: "Buyout fee (bps)",
  adminFeeCollector: "Fee collector address",
  adminMaxValidityMs: "Max validity window (ms)",
  adminPropose: "Propose Settings",
  adminApply: "Apply Pending",
  adminPending: "Pending proposal",
  adminApplyAfter: "Apply after",
  adminNoPending: "No pending proposal",
  adminBadBps: "Fee bps must be between 0 and 500.",
  adminBadCollector: "Invalid fee collector address.",
  adminBadMaxValidity: "Max validity must be positive.",
  errBeneficiaryRequired: "Beneficiary address is required.",
  errAmountPositive: "Amount must be greater than 0.",
  errAmountMinUtxo: "Amount must be at least 2 ADA.",
  errDurationPositive: "Duration must be greater than 0.",
  errInvalidSchedule: "Invalid schedule.",
  reasonListedNotEnded: "Stream is listed for buyout and has not ended yet.",
  reasonPaused: "Protocol is paused.",
  reasonListingExpired: "Listing deadline has expired.",
  reasonNotRecoverable: "Stream is not past recovery time yet.",
  statusFullyVested: "Fully vested",
  statusActive: "Active",
  statusExpiredListing: "Expired listing",
  statusListed: "Listed",
  statusRecoverable: "Recoverable",
  statusPausedBlocked: "Paused",
  starts: "Starts",
  ends: "Ends",
  recovery: "Recovery",
  deadline: "Deadline",
  noDeadline: "No deadline",
  reasonAskMin: "Ask price must be at least 5 ADA.",
  reasonSellerNetMin: "Seller net proceeds must be at least 1.5 ADA.",
  reasonDeadlineFuture: "Deadline must be in the future.",
  actionImpact: "Action impact",
  actionCancelStream: "Cancel Stream",
  cancelAfterRecovery: "Cancel available after recovery time.",
};

const es: Dict = {
  language: "Idioma",
  provider: "Proveedor",
  protocol: "Protocolo",
  paused: "PAUSADO",
  live: "ACTIVO",
  fee: "Comisión",
  settingsNotInitialized: "Settings: no inicializado",
  connectWallet: "Conectar wallet",
  initSettings: "Inicializar Settings",
  proposePause: "Proponer pausa",
  proposeUnpause: "Proponer reanudación",
  applyPending: "Aplicar pendiente",
  networkWarning: "La wallet conectada no está en Cardano Preprod (networkId !== 0). Cambiá a Preprod.",
  viewOnCardanoscan: "Ver en Cardanoscan",
  createVestingStream: "Crear stream de vesting",
  beneficiaryAddress: "Dirección del beneficiario (Preprod)",
  amountAda: "Monto (ADA)",
  durationMin: "Duración (min)",
  revocableEscrow: "Revocable (Escrow / Clawback justo)",
  preserveStake: "Preservar StakeCredential de la tesorería",
  createStream: "Crear stream",
  marketTitle: "Streams on-chain y mercado de factoring",
  all: "Todos",
  asPayer: "Como pagador",
  asBeneficiary: "Como beneficiario",
  listedForBuyout: "En venta (buyout)",
  refresh: "Actualizar",
  extraStakePlaceholder: "Stake key hash extra para monitorear (stake de la tesorería pagadora)",
  useConnectedStakeHash: "Usar stake hash conectado",
  noStreams: "No se encontraron streams activos.",
  connectToView: "Conectá la wallet e inicializá Settings para ver los streams.",
  vested: "liberado",
  revocable: "Revocable",
  confirmed: "Confirmado",
  forSale: (askAda, discountPct) => "En venta @ " + askAda + " ADA (" + discountPct + "% descuento)",
  buyoutSplit: (seller, fee) => "Reparto del buyout: Vendedor " + seller + " ADA | Comisión protocolo " + fee + " ADA",
  claimAccrued: "Reclamar acumulado",
  claimAll: "Reclamar todos",
  metricsTvl: "Valor Total Bloqueado (TVL)",
  metricsActive: "Streams Activos",
  metricsListed: "En Venta",
  metricsVested: "Devengado Ahora",
  confirmIrrevocable: "Confirmar irrevocable",
  fairRevoke: "Revocar (clawback justo)",
  listForBuyout: "Listar para buyout",
  cancelListing: "Cancelar listado",
  buyStreamNow: "Comprar stream ahora",
  promptBeneficiaryClawback: "Dirección del beneficiario para el pago del clawback justo:",
  promptAskPrice: "Precio pedido en ADA (mín 5):",
  promptDeadlineHours: "Vigencia de la oferta en horas (vacío = sin vencimiento):",
  promptNewBeneficiary: "Dirección del nuevo beneficiario (transferencia gratuita, sin venta):",
  promptTopUpAda: "ADA a agregar al stream:",
  actionTopUp: "Aumentar fondos del stream",
  topUp: "Aumentar fondos",
  invalidAddress: "Dirección inválida (se requiere una dirección de clave)",
  actionTransfer: "Transferir beneficiario",
  transferBeneficiary: "Transferir",
  promptSellerAddress: "Dirección del vendedor:",
  promptFeeCollectorAddress: "Dirección del cobrador de comisión:",
  connectingWallet: "Conectando wallet...",
  connected: (wallet) => "Conectado " + wallet + " (Preprod)",
  walletNotPreprod: "Advertencia: la wallet no está en Preprod (networkId !== 0)",
  buildingTx: (label) => label + ": construyendo transacción...",
  awaitingSignature: (label) => label + ": esperando firma CIP-30...",
  submitted: (label, txHash) => label + ": enviada " + txHash.slice(0, 12) + "...",
  txFailed: (label, err) => label + " falló: " + err,
  launchingSettings: "Lanzando ProtocolSettings (30 bps)...",
  settingsLaunched: (txHash) => "Settings lanzado: " + txHash,
  actionClaim: "Reclamar",
  actionConfirm: "Confirmar",
  actionRevoke: "Revocar",
  actionListBuyout: "Listar para buyout",
  actionCancelListing: "Cancelar listado",
  actionBuyout: "Comprar stream",
  actionProposePause: "Proponer pausa",
  actionProposeUnpause: "Proponer reanudación",
  actionApplySettings: "Aplicar settings",
  actionCreateStream: "Crear stream",
  claimableNow: "Disponible para reclamar",
  remaining: "Queda en el stream",
  total: "Total",
  gasHint: "Para reclamar se necesita un pequeño saldo de ADA en tu wallet (fee + collateral de Plutus).",
  missingGas: "Tu wallet no tiene ADA suficiente para pagar la fee/collateral de la transacción. Los fondos del stream están bloqueados en el contrato y no se pueden usar como collateral. Enviá 5-10 tADA a esta wallet y volvé a intentar.",
  adminTitle: "Gobernanza del Protocolo",
  adminOwner: "Propietario",
  adminNotOwner: "Solo la clave de autorización puede proponer o aplicar cambios.",
  adminFeeBps: "Comisión de buyout (bps)",
  adminFeeCollector: "Dirección recaudadora",
  adminMaxValidityMs: "Ventana máxima de validez (ms)",
  adminPropose: "Proponer Cambios",
  adminApply: "Aplicar Pendiente",
  adminPending: "Propuesta pendiente",
  adminApplyAfter: "Aplicar después de",
  adminNoPending: "Sin propuesta pendiente",
  adminBadBps: "Los bps deben estar entre 0 y 500.",
  adminBadCollector: "Dirección recaudadora inválida.",
  adminBadMaxValidity: "La validez máxima debe ser positiva.",
  errBeneficiaryRequired: "La dirección del beneficiario es obligatoria.",
  errAmountPositive: "El monto debe ser mayor a 0.",
  errAmountMinUtxo: "El monto debe ser al menos 2 ADA.",
  errDurationPositive: "La duración debe ser mayor a 0.",
  errInvalidSchedule: "Cronograma inválido.",
  reasonListedNotEnded: "El stream está listado para buyout y aún no finalizó.",
  reasonPaused: "El protocolo está en pausa.",
  reasonListingExpired: "El plazo del listado expiró.",
  reasonNotRecoverable: "El stream aún no superó el tiempo de recuperación.",
  statusFullyVested: "Totalmente devengado",
  statusActive: "Activo",
  statusExpiredListing: "Listado expirado",
  statusListed: "Listado",
  statusRecoverable: "Recuperable",
  statusPausedBlocked: "Pausado",
  starts: "Inicio",
  ends: "Fin",
  recovery: "Recuperación",
  deadline: "Vencimiento",
  noDeadline: "Sin vencimiento",
  reasonAskMin: "El precio pedido debe ser al menos 5 ADA.",
  reasonSellerNetMin: "El neto para el vendedor debe ser al menos 1.5 ADA.",
  reasonDeadlineFuture: "El vencimiento debe estar en el futuro.",
  actionImpact: "Impacto de la acción",
  actionCancelStream: "Cancelar Stream",
  cancelAfterRecovery: "Cancelación disponible tras el tiempo de recuperación.",
};

const dicts: Record<Lang, Dict> = { en, es };

type I18nContextValue = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: Dict;
};

const I18nContext = createContext<I18nContextValue | null>(null);

function detectLang(): Lang {
  const saved = localStorage.getItem("liquivest_lang");
  if (saved === "en" || saved === "es") return saved;
  const nav = (navigator.language || "").toLowerCase();
  return nav.startsWith("es") ? "es" : "en";
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectLang);
  const setLang = (next: Lang) => {
    setLangState(next);
    localStorage.setItem("liquivest_lang", next);
  };
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const value = useMemo(() => ({ lang, setLang, t: dicts[lang] }), [lang]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}
