import { useEffect, useMemo, useState } from "react";
import type { BrowserWallet, UTxO } from "@meshsdk/core";
import {
  type GiftCardProvider,
  launchWalletConfigSettings,
  type LiquiVestContract,
  type ProtocolSettings,
  SmartWalletTreasury,
} from "liquivest-off-chain";
import type { Lang } from "../i18n.tsx";
import { cardanoscanBase, fmtAda, shortHash } from "../utils.ts";

type StoredVaultConfig = {
  seedTxHash?: string;
  seedOutputIndex?: number;
  spendingLimitAda: string;
  walletConfigPolicyId: string;
  walletConfigTokenName: string;
  walletConfigAddress: string;
};

const STORAGE_KEY = "liquivest_smart_vault_v2";

type Props = {
  lang: Lang;
  network: "preprod" | "preview" | "mainnet";
  provider: GiftCardProvider;
  wallet: BrowserWallet | null;
  contract: LiquiVestContract | null;
  settingsClient: ProtocolSettings | null;
  pkh: string;
  address: string;
  busy: boolean;
  onExecuteTx: (label: string, buildFn: () => Promise<unknown>) => Promise<void>;
};

export function SmartWalletTab({
  lang,
  network,
  provider,
  wallet,
  contract,
  settingsClient,
  pkh,
  address,
  busy,
  onExecuteTx,
}: Props) {
  const tr = (en: string, es: string) => (lang === "es" ? es : en);

  const [vaultCfg, setVaultCfg] = useState<StoredVaultConfig | null>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as StoredVaultConfig) : null;
    } catch {
      return null;
    }
  });
  const [limitAda, setLimitAda] = useState(vaultCfg?.spendingLimitAda ?? "100");
  const [depositAda, setDepositAda] = useState("50");
  const [fundBenAddr, setFundBenAddr] = useState("");
  const [fundAda, setFundAda] = useState("25");
  const [fundDays, setFundDays] = useState("10");
  const [vaultUtxos, setVaultUtxos] = useState<UTxO[]>([]);

  const treasury = useMemo(() => {
    if (
      !vaultCfg ||
      !vaultCfg.seedTxHash ||
      vaultCfg.seedOutputIndex === undefined ||
      !vaultCfg.walletConfigPolicyId ||
      !vaultCfg.walletConfigTokenName ||
      !wallet ||
      !pkh
    ) {
      return null;
    }
    // LV-09 treasury is governed by delegated withdraw-0 scripts (allow_list + datum_check + fee_cap)
    // rather than a single spending limit. We pin to the configured stream address; until the
    // stream address is known/configured we cannot construct the treasury safely.
    const streamAddress = localStorage.getItem("liquivest_vault_stream_address_" + network) || "";
    if (!streamAddress) return null;
    return new SmartWalletTreasury({
      provider,
      network,
      wallet,
      seedUtxo: {
        txHash: vaultCfg.seedTxHash,
        outputIndex: vaultCfg.seedOutputIndex,
      },
      settingsPolicy: vaultCfg.walletConfigPolicyId,
      settingsTokenName: vaultCfg.walletConfigTokenName,
      admin: { kind: "key", hash: pkh },
      liquivestScriptHash: localStorage.getItem("liquivest_vault_stream_hash_" + network) || "",
      liquivestStreamAddress: streamAddress,
      maxFeeLovelace: Math.round((Number(vaultCfg.spendingLimitAda) || 3) * 1_000_000),
    });
  }, [vaultCfg, wallet, pkh, provider, network]);

  async function refreshVault() {
    if (!treasury) return;
    try {
      const u = await treasury.fetchTreasuryUtxos();
      setVaultUtxos(u);
    } catch {
      setVaultUtxos([]);
    }
  }

  useEffect(() => {
    refreshVault();
  }, [treasury]);

  function saveCfg(next: StoredVaultConfig | null) {
    setVaultCfg(next);
    if (next) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(STORAGE_KEY);
  }

  const primaryVaultUtxo = vaultUtxos[0] ?? null;
  const vaultLovelace = primaryVaultUtxo
    ? BigInt(primaryVaultUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0")
    : 0n;

  return (
    <div className="lv-card">
      <div className="lv-card-header">
        <div>
          <h2 className="lv-card-title">
            {tr("B2B Smart Wallet Vault (ContractsLibrary + Plutus V3)", "Bóveda Smart Wallet B2B (ContractsLibrary + Plutus V3)")}
          </h2>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-secondary)" }}>
            {tr(
              "Enforce on-chain per-transaction spending caps via the lovelace_spending_limit withdrawal validator before originating LiquiVest streams.",
              "Aplicá límites de gasto por transacción on-chain mediante el validador lovelace_spending_limit antes de originar streams.",
            )}
          </p>
        </div>
        {vaultCfg && (
          <button className="lv-btn lv-btn-secondary" onClick={() => saveCfg(null)}>
            {tr("Reset Vault Config", "Reiniciar Bóveda")}
          </button>
        )}
      </div>

      {!wallet || !pkh ? (
        <div className="lv-banner">
          {tr("Connect your Cardano Preprod wallet to deploy or manage a Corporate Smart Wallet.", "Conectá tu wallet Preprod para desplegar o gestionar una Smart Wallet corporativa.")}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {/* Step 1: Deploy Corporate Smart Wallet */}
          <div className="lv-inline-drawer" style={{ marginTop: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <strong>{tr("Step 1 · Deploy Corporate Smart Wallet", "Paso 1 · Desplegar Smart Wallet Corporativa")}</strong>
              {vaultCfg && (
                <span className="lv-pill lv-pill-emerald">
                  {tr(`Configured (Cap: ${vaultCfg.spendingLimitAda} ADA)`, `Configurada (Límite: ${vaultCfg.spendingLimitAda} ADA)`)}
                </span>
              )}
            </div>
            <div className="lv-grid-2" style={{ marginTop: 10 }}>
              <div>
                <label className="lv-label">{tr("Per-Tx Spending Limit (ADA)", "Límite por Transacción (ADA)")}</label>
                <input
                  className="lv-input mono"
                  type="number"
                  min="5"
                  value={limitAda}
                  onChange={(e) => setLimitAda(e.target.value)}
                />
              </div>
              <div style={{ display: "flex", alignItems: "flex-end", gap: 8, flexWrap: "wrap" }}>
                <button
                  className="lv-btn lv-btn-secondary"
                  disabled={busy || Boolean(vaultCfg?.walletConfigPolicyId)}
                  onClick={async () => {
                    await onExecuteTx(tr("1a · Init WalletConfig NFT", "1a · Init WalletConfig NFT"), async () => {
                      const res = await launchWalletConfigSettings({
                        provider,
                        wallet,
                        network,
                        members: [pkh],
                        threshold: 1,
                      });
                      saveCfg({
                        walletConfigPolicyId: res.policyId,
                        walletConfigTokenName: res.tokenName,
                        walletConfigAddress: res.address,
                        spendingLimitAda: limitAda,
                      });
                      return res.built;
                    });
                  }}
                >
                  {tr("1a · Init WalletConfig NFT", "1a · Init WalletConfig NFT")}
                </button>
                <button
                  className="lv-btn lv-btn-primary"
                  disabled={busy || !vaultCfg?.walletConfigPolicyId}
                  onClick={async () => {
                    if (!vaultCfg?.walletConfigPolicyId) return;
                    const utxos = await wallet.getUtxos();
                    if (utxos.length === 0) throw new Error("Wallet has no UTxOs");
                    const seed = utxos[0];
                    const nextCfg: StoredVaultConfig = {
                      ...vaultCfg,
                      seedTxHash: seed.input.txHash,
                      seedOutputIndex: seed.input.outputIndex,
                      spendingLimitAda: limitAda,
                    };
                    const streamAddress = localStorage.getItem("liquivest_vault_stream_address_" + network) || "";
                    const streamHash = localStorage.getItem("liquivest_vault_stream_hash_" + network) || "";
                    if (!streamAddress || !streamHash) {
                      throw new Error("Set the target LiquiVest stream address/hash in localStorage (liquivest_vault_stream_address_/liquivest_vault_stream_hash_) before minting the treasury.");
                    }
                    const sw = new SmartWalletTreasury({
                      provider,
                      network,
                      wallet,
                      seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
                      settingsPolicy: vaultCfg.walletConfigPolicyId,
                      settingsTokenName: vaultCfg.walletConfigTokenName,
                      admin: { kind: "key", hash: pkh },
                      liquivestScriptHash: streamHash,
                      liquivestStreamAddress: streamAddress,
                    });
                    saveCfg(nextCfg);
                    await onExecuteTx(tr("1b · Mint Smart Wallet NFT", "1b · Mintear NFT Smart Wallet"), () =>
                      sw.mintWalletToken(seed),
                    );
                    setTimeout(refreshVault, 3000);
                  }}
                >
                  {tr("1b · Mint Smart Wallet NFT", "1b · Mintear NFT Smart Wallet")}
                </button>
              </div>
            </div>
            {treasury && (
              <div style={{ marginTop: 10, fontSize: 12, color: "var(--text-secondary)" }}>
                <span>{tr("Vault Script Address:", "Dirección Bóveda:")} </span>
                <a
                  href={`${cardanoscanBase(network)}/address/${treasury.walletAddress}`}
                  target="_blank"
                  rel="noreferrer"
                  className="mono"
                  style={{ color: "#38bdf8" }}
                >
                  {shortHash(treasury.walletAddress, 14, 10)}
                </a>
              </div>
            )}
          </div>

          {/* Step 2: Deposit Funds to Vault */}
          <div className="lv-inline-drawer" style={{ marginTop: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <strong>{tr("Step 2 · Deposit Funds to Vault", "Paso 2 · Depositar Fondos a la Bóveda")}</strong>
              <span className="mono" style={{ color: "#34d399", fontWeight: 700 }}>
                {tr("Vault Balance:", "Balance Bóveda:")} {fmtAda(vaultLovelace)} ADA
              </span>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <input
                className="lv-input mono"
                style={{ maxWidth: 180 }}
                type="number"
                min="2"
                value={depositAda}
                onChange={(e) => setDepositAda(e.target.value)}
              />
              <button
                className="lv-btn lv-btn-primary"
                disabled={busy || !treasury || !primaryVaultUtxo}
                onClick={async () => {
                  if (!treasury || !primaryVaultUtxo) return;
                  await onExecuteTx(tr("Deposit to Vault", "Depositar en Bóveda"), () =>
                    treasury.deposit(
                      primaryVaultUtxo,
                      BigInt(Math.round((Number(depositAda) || 0) * 1_000_000)),
                    ),
                  );
                  setTimeout(refreshVault, 3000);
                }}
              >
                {tr("Deposit ADA", "Depositar ADA")}
              </button>
              <button className="lv-btn lv-btn-secondary" onClick={refreshVault}>
                {tr("Refresh Vault UTxO", "Actualizar UTxO")}
              </button>
            </div>
          </div>

          {/* Step 3: Fund LiquiVest Stream from Vault */}
          <div className="lv-inline-drawer" style={{ marginTop: 0 }}>
            <strong style={{ display: "block", marginBottom: 8 }}>
              {tr("Step 3 · Fund LiquiVest Stream from Vault (Enforces Per-Tx Limit On-Chain)", "Paso 3 · Fondear Stream desde la Bóveda (Límite On-Chain)")}
            </strong>
            <div className="lv-grid-3">
              <div>
                <label className="lv-label">{tr("Beneficiary Address", "Beneficiario")}</label>
                <input
                  className="lv-input mono"
                  placeholder={address || "addr_test1..."}
                  value={fundBenAddr}
                  onChange={(e) => setFundBenAddr(e.target.value)}
                />
              </div>
              <div>
                <label className="lv-label">{tr(`Amount ADA (Cap: ${vaultCfg?.spendingLimitAda ?? limitAda} ADA)`, "Monto ADA")}</label>
                <input
                  className="lv-input mono"
                  type="number"
                  min="2"
                  value={fundAda}
                  onChange={(e) => setFundAda(e.target.value)}
                />
              </div>
              <div>
                <label className="lv-label">{tr("Duration (Days)", "Duración (Días)")}</label>
                <input
                  className="lv-input mono"
                  type="number"
                  min="1"
                  value={fundDays}
                  onChange={(e) => setFundDays(e.target.value)}
                />
              </div>
            </div>
            {vaultCfg && Number(fundAda) > Number(vaultCfg.spendingLimitAda) && (
              <div className="lv-banner lv-banner-error" style={{ marginTop: 10, marginBottom: 0 }}>
                {tr(
                  `Warning: ${fundAda} ADA exceeds your Smart Wallet limit (${vaultCfg.spendingLimitAda} ADA). The Plutus V3 lovelace_spending_limit validator will reject this transaction on-chain!`,
                  `Advertencia: ${fundAda} ADA supera el límite (${vaultCfg.spendingLimitAda} ADA). El validador Plutus V3 rechazará esta transacción on-chain.`,
                )}
              </div>
            )}
            <div style={{ marginTop: 12 }}>
              <button
                className="lv-btn lv-btn-primary"
                disabled={busy || !treasury || !contract || !primaryVaultUtxo || !vaultCfg}
                onClick={async () => {
                  if (!treasury || !contract || !primaryVaultUtxo || !vaultCfg) return;
                  const now = Date.now();
                  await onExecuteTx(tr("Fund Stream from Vault", "Fondear Stream desde Bóveda"), async () => {
                    const cfgUtxos = await provider.fetchAddressUTxOs(
                      vaultCfg.walletConfigAddress,
                      `${vaultCfg.walletConfigPolicyId}${vaultCfg.walletConfigTokenName}`,
                    );
                    const walletSettingsUtxo = cfgUtxos[0];
                    if (!walletSettingsUtxo) {
                      throw new Error("WalletConfig Settings UTxO not indexed yet; wait ~20s and retry.");
                    }
                    return treasury.createStreamFromSmartWallet({
                      treasuryUtxo: primaryVaultUtxo,
                      walletSettingsUtxo,
                      beneficiaryAddress: fundBenAddr.trim() || address,
                      amountLovelace: BigInt(Math.round((Number(fundAda) || 0) * 1_000_000)),
                      startTimeMs: now,
                      endTimeMs: now + (Number(fundDays) || 10) * 86_400_000,
                      revocable: true,
                      signerKeyHashes: [pkh],
                    });
                  });
                  setTimeout(refreshVault, 3000);
                }}
              >
                {tr("Execute Atomic Vault-to-Stream Tx", "Ejecutar Tx Atómica Bóveda → Stream")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
