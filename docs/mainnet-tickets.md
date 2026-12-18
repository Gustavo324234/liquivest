# LiquiVest — Backlog Maestro de Tickets para Cardano Mainnet

Este documento contiene el diseño congelado, el **Contrato Técnico Obligatorio (ABI + Reglas Anti-Alucinación)** y los **22 tickets (`LV-01` a `LV-22`)** diseñados para ser ejecutados en orden por modelos implementadores sin ambigüedad ni deriva entre componentes.

> **Instrucción para pasar tickets a modelos ejecutores:** Al delegar cualquier ticket `LV-XX` a otro modelo, adjunta siempre la sección **"Contrato Técnico Obligatorio (Leer antes de cualquier ticket)"** junto con el bloque del ticket correspondiente. No marcar ningún ticket como terminado sin que su comando de **Verificación Obligatoria** pase con código de salida `0`.

---

## Contrato Técnico Obligatorio (Leer antes de cualquier ticket)

### 1. ABI Congelado e Índices CBOR (On-Chain ↔ Off-Chain)

Cualquier discrepancia en el orden de campos o índices `Constr` rompe la deserialización en Plutus V3. **Respetar este orden exacto:**

```aiken
// 1. ProtocolSettings (en on-chain/lib/protocol_settings.ak)
// Constr 0 [Constr 0 [pause_protocol, buyout_fee_bps, fee_collector, max_validity_ms]]
pub type LiquiVestParams {
  pause_protocol: Bool,       // Constr 0 [] = False, Constr 1 [] = True
  buyout_fee_bps: Int,        // 0 <= buyout_fee_bps <= 500
  fee_collector: Address,     // cardano/address.Address (Constr 0 [payment_cred, Option<StakeCredential>])
  max_validity_ms: Int,       // >= 60_000
}

pub type ProtocolSettings {
  params: LiquiVestParams,    // Wrapper Constr 0 [LiquiVestParams] requerido por settings_typed
}

// 2. StreamDatum (en on-chain/lib/liquivest/types.ak)
// Constr 0 [ask_policy, ask_name, ask_amount, deadline]
pub type BuyoutTerms {
  ask_policy: PolicyId,       // "" para ADA
  ask_name: AssetName,        // "" para ADA
  ask_amount: Int,            // >= 5_000_000 si ADA; > 0 si token
  deadline: Option<Int>,      // Constr 0 [Int] = Some(d) (con d <= end_time), Constr 1 [] = None
}

// Constr 0 [schedule, beneficiary_stake, revocable, buyout]
pub type StreamDatum {
  schedule: VestingDatum,                     // contracts_library/vesting/types.VestingDatum (schedule.vesting tiene EXACTAMENTE 1 elemento)
  beneficiary_stake: Option<StakeCredential>, // Constr 0 [Inline(Credential)] o Constr 1 []
  revocable: Bool,
  buyout: Option<BuyoutTerms>,
}

// 3. StreamRedeemer — Índices exactos 0..9 (NO alterar orden)
pub type StreamRedeemer {
  Claim                                                                                      // Constr 0 []
  Cancel                                                                                     // Constr 1 []
  Revoke                                                                                     // Constr 2 []
  ConfirmStream                                                                              // Constr 3 []
  ListForBuyout { terms: BuyoutTerms }                                                       // Constr 4 [BuyoutTerms]
  CancelBuyout                                                                               // Constr 5 []
  BuyoutStream { new_beneficiary: Credential, new_beneficiary_stake: Option<StakeCredential> } // Constr 6 [Credential, Option<StakeCredential>]
  TransferBeneficiary { new_beneficiary: Credential, new_beneficiary_stake: Option<StakeCredential> } // Constr 7 [Credential, Option<StakeCredential>]
  SplitStream { split_bps: Int }                                                             // Constr 8 [Int]
  MutualEarlySettle { settle_amount: Int }                                                   // Constr 9 [Int]
}
```

### 2. Reglas Anti-Alucinación (Aiken v1.1.24 / stdlib v4.0.0 / MeshJS v2.0.1 / contracts-library v0.2.0)

1. **Aiken stdlib v4 (`aiken-lang/stdlib` v4.0.0):**
   - El tipo de valor en `cardano/assets` se llama `Value` **NO existe**; usar `Assets` (o funciones de `cardano/assets` como `lovelace_of`, `quantity_of`, `flatten`, `without_lovelace`, `from_lovelace`, `add`).
   - Alias de imports en Aiken v1.1.24: escribir `use modulo/sub.{Tipo} as alias`, **nunca** `use modulo/sub as alias.{Tipo}`.
   - Cast a `Data`: declarar explícitamente `let d: Data = valor` antes de pasar a `InlineDatum(d)`.
2. **MeshJS v2 (`@meshsdk/core@2.0.1`) — NO usar APIs viejas de Mesh v1 (`MeshTxBuilder`):**
   - Usar `TxBuilder` con partes declarativas (`spend`, `output`, `mint`, `withdrawal`, `certificate`, `referenceInput`, `guard`, `validity`, `collateral`).
   - **CIP-33 Reference Script en Mesh v2:**
     - Para publicar el script en un UTxO: `output({ address, value, scriptRef: { code: streamScriptCbor, version: "V3" } })` (la propiedad se llama **`scriptRef`**, NO `referenceScript`).
     - Para gastar usando ese UTxO de referencia: `spend.plutus({ utxo: streamUtxo, script: { reference: refScriptUtxo }, redeemer: { data } })` (usar **`script: { reference }`**, NO `spendingTxInReference`).
3. **Multisig Nativo con `contracts_library/authorization.is_authorized`:**
   - En `contracts-library`, toda credencial `Script(hash)` (incluyendo un **Native Script Multisig**) se autoriza on-chain verificando un retiro de `0` lovelace (`withdraw-0`) en `tx.withdrawals` para ese `Script(hash)`.
   - Off-chain en Mesh v2: un Native Script Multisig debe registrar una única vez su stake credential (`certificate.stakeRegistration({ stake: { nativeScript } })`) y en cada acción autorizada incluir **`withdrawal.native({ script: nativeScript, amount: 0n })`**.
   - Al llamar a `proposeParts` / `applyParts` de `@contracts-library/meshjs` con un Native Script Multisig, pasar **`authorizer: { manual: true }`** y añadir `withdrawal.native(...)` manualmente (porque `ScriptAuthorizer` por defecto construye `withdrawal.plutus` y fallaría con un Native Script).
   - Codificación de `Address` completo off-chain: usar `addressToData(bech32)` exportado por `@contracts-library/meshjs` (nota: direcciones con *pointer stake* no están soportadas; validar y rechazarlas).
4. **Fórmula exacta de Fees (`compute_fee_split`):**
   - `raw_fee = (amount * buyout_fee_bps + 9_999) / 10_000` (redondeo `ceil` entero exacto, sin flotantes).
   - Si `buyout_fee_bps == 0` → `fee = 0`, `seller_net = amount`.
   - Si el activo de pago es **ADA** (`policy == ""`, `name == ""`) y `buyout_fee_bps > 0` → `fee = max(raw_fee, 1_500_000)`, y exigir `seller_net = amount - fee >= 1_500_000`.
   - Si el activo de pago es **Token Nativo** y `buyout_fee_bps > 0` → `fee = max(raw_fee, 1)`, y exigir `seller_net = amount - fee > 0` (el `min-ADA` acompañante lo impone automáticamente el ledger de Cardano).
5. **Fronteras de paquetes (`AGENTS.md`):**
   - Ningún paquete importa código fuente `.ak` ni `.ts` cruzado entre carpetas: `on-chain` produce `blueprint/plutus.json`; `off-chain` empaqueta el blueprint en `dist/`; `server` y `frontend` consumen únicamente los exports públicos de `"liquivest-off-chain"` (y `"liquivest-off-chain/node"` en Node).
   - Idioma en código: comentarios, docstrings, nombres de variables/tests y mensajes de commit siempre en **inglés**.

---

## Mapa de Dependencias entre Tickets

```mermaid
flowchart TD
  LV01["LV-01: Spec Formal I/C/R/P"] --> LV02["LV-02: ProtocolSettings Address"]
  LV01 --> LV03["LV-03: Tipos y Reglas On-Chain"]
  LV02 --> LV04["LV-04: Validador Core (6 Redeemers)"]
  LV03 --> LV04
  LV04 --> LV05["LV-05: Validador Market & Settle (4 Redeemers)"]
  LV05 --> LV06["LV-06: Unit Tests + Fuzzing (aiken-lang/fuzz)"]

  LV02 --> LV07["LV-07: Settings Off-Chain Multisig + Timelock"]
  LV05 --> LV08["LV-08: LiquiVestContract + CIP-33 Ref Script"]
  LV07 --> LV08
  LV08 --> LV09["LV-09: SmartWalletTreasury Blindada"]
  LV08 --> LV10["LV-10: StrictProvider + SignedRequest CIP-8"]
  LV08 --> LV11["LV-11: Verificador CBOR Anti-Drain"]
  LV06 --> LV12["LV-12: E2E + Attack Tests en Nodo Yaci"]
  LV09 --> LV12
  LV11 --> LV12

  LV10 --> LV13["LV-13: Paquete server/ + SQLite"]
  LV13 --> LV14["LV-14: Proxy /api/provider + Indexador /api/streams"]
  LV11 --> LV15["LV-15: Hand-off Co-Firma /api/settlements"]
  LV13 --> LV15
  LV14 --> LV16["LV-16: Sandbox /api/demo (Preprod) + Server Tests"]
  LV15 --> LV16

  LV14 --> LV17["LV-17: Frontend Mainnet/Preprod + live-utxos"]
  LV15 --> LV18["LV-18: UI Co-Firma 2 Pasos + Orderbook Multi-Asset"]
  LV17 --> LV18
  LV16 --> LV19["LV-19: Guía /try Preprod + Frontend Vitest Suite"]
  LV18 --> LV19

  LV12 --> LV20["LV-20: CI/CD Estricto + check-versions + devnet.yml"]
  LV16 --> LV20
  LV19 --> LV20
  LV20 --> LV21["LV-21: Redeploy Preprod CIP-33 + deployment.test.ts"]
  LV21 --> LV22["LV-22: Despliegue VPS + Auditoría + Ceremonia Mainnet"]
```

---

## Milestone 1: Especificación Formal y Núcleo On-Chain

### [LV-01] Reescribir especificación formal `spec/liquivest.md` y `spec/treasury.md` con matriz trazable I/C/R/P
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `security`, `documentation`
- **Blocked by:** `None`
- **Archivos afectados:** `spec/liquivest.md`, `spec/treasury.md`, `spec/README.md`

#### Contexto y Alcance
Documentar formalmente el protocolo definitivo antes de tocar el validador Plutus V3:
- Modelo de **1 activo de vesting por UTxO** (`schedule.vesting == [single_asset]`, ya sea ADA puro o 1 token nativo + `min-ADA`).
- Conjunto podado de **10 redeemers** (eliminando `TopUp` y `AcceptOffer`).
- Esquema `StreamDatum` con `beneficiary_stake: Option<StakeCredential>` y `buyout: Option<BuyoutTerms>` (`ask_policy`, `ask_name`, `ask_amount`, `deadline`).
- Esquema `LiquiVestParams` con `fee_collector: Address` completo.
- Especificación de `SmartWalletTreasury` en `spec/treasury.md` (`locker == DAO Admin`, `full_recipient_allow_list`, `recipient_datum_check`, `fee_cap`).

#### Criterios de Aceptación
- [ ] `spec/liquivest.md` enumera todos los Invariantes (`I1–I10`), condiciones de Completitud (`C*`), condiciones de Rechazo/Soundness (`R*`) y Propiedades para fuzzing (`P*`).
- [ ] Define explícitamente la fórmula `ceil(amount * buyout_fee_bps / 10_000)` con piso `1.5 ADA` para settlements en ADA y `>= 1` unidad para settlements en tokens nativos.
- [ ] Documenta la regla anti-sniping `Finite(ub) <= min(deadline, schedule.end_time)` en `BuyoutStream` y el chequeo de input único en `MutualEarlySettle`.
- [ ] `spec/treasury.md` documenta las garantías y límites del `SmartWallet` de `contracts-library`.

---

### [LV-02] Actualizar `ProtocolSettings` on-chain con `fee_collector: Address` completo
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `security`
- **Blocked by:** `LV-01`
- **Archivos afectados:** `on-chain/lib/protocol_settings.ak`

#### Contexto y Alcance
Hoy `LiquiVestParams.fee_collector` es un `ByteArray` de 28 bytes interpretado como `VerificationKey`, lo que impide usar una tesorería Multisig (`Script`) como colector de comisiones y no protege su `StakeCredential`.

#### Criterios de Aceptación
- [ ] `LiquiVestParams.fee_collector` pasa a tipo `Address` de `cardano/address` (validando credenciales de 28 bytes para `VerificationKey` o `Script`, más `StakeCredential` opcional válido).
- [ ] Se mantienen las cotas on-chain `0 <= buyout_fee_bps <= 500` y `max_validity_ms >= 60_000`.
- [ ] Se mantiene el wrapper `ProtocolSettings { params: LiquiVestParams }` (`Constr(0, [_])`) compatible con `settings_typed` de `contracts-library`.
- [ ] Tests unitarios en `on-chain/lib/protocol_settings.ak` cubren tanto colectores `VerificationKey` como `Script` Multisig con y sin stake key.

---

### [LV-03] Modularizar tipos, reglas contables y fixtures on-chain (`on-chain/lib/liquivest/*`)
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `security`
- **Blocked by:** `LV-01`
- **Archivos afectados:** `on-chain/lib/liquivest/types.ak`, `on-chain/lib/liquivest/rules.ak`, `on-chain/lib/liquivest/fixtures.ak`, `on-chain/lib/helpers.ak`

#### Contexto y Alcance
Extraer del monolito actual toda la lógica contable y de tipos en módulos auditables e independientes para poder probarlos directamente con pruebas unitarias y fuzzing.

#### Criterios de Aceptación
- [ ] `types.ak` define `BuyoutTerms`, `StreamDatum` (con `beneficiary_stake` y `buyout`) y `StreamRedeemer` con las 10 variantes finales.
- [ ] `rules.ak` implementa:
  - Extracción y validación de activo único (`expect_single_vesting_asset`).
  - Reconstrucción de `Address` completo del beneficiario (`beneficiary_address(cred, stake)`).
  - Pago etiquetado `paid_to_address(outputs, exact_address, policy, name, own_ref)` exigiendo `o.address == exact_address` y `o.datum == InlineDatum(own_ref)` (elimina inyección de stake ajeno y double-satisfaction).
  - Cálculo de `owed_at_upper_bound` compartido entre `Cancel` y `Revoke` (elimina duplicación).
  - Cálculo de fee `compute_fee_split(amount, is_ada, fee_bps)` usando redondeo hacia arriba (`ceil`) para el fee del protocolo, piso `1_500_000` lovelace en ADA cuando `fee_bps > 0`, y `>= 1` unidad en tokens cuando `fee_bps > 0`.
- [ ] `fixtures.ak` provee constructores reutilizables de transacciones, UTxOs ADA y UTxOs de tokens (`USDM`) para los tests.

---

### [LV-04] Refactorizar validador `stream.spend` — Operaciones Core No-Pausables (6 Redeemers)
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `security`
- **Blocked by:** `LV-02`, `LV-03`
- **Archivos afectados:** `on-chain/validators/liquivest.ak`

#### Contexto y Alcance
Implementar de forma limpia y modular las 6 operaciones de custodia y control que **nunca pueden ser bloqueadas por `pause_protocol`**: `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `TransferBeneficiary` y `SplitStream`.

#### Criterios de Aceptación
- [ ] `Claim` nunca lee `Settings` (inmune a pausa o falta de `Settings` UTxO), exige `buyout == None || lb >= end_time`, y preserva `address` completo y `total - vested(lb)` antes de `end_time`.
- [ ] `Cancel` exige intervalo finito íntegramente posterior a `recovery_time` y liquida cualquier devengado pendiente a `beneficiary_address` completo con `InlineDatum(own_ref)`.
- [ ] `Revoke` exige `revocable == True`, ventana `ub - lb <= max_validity_ms` y paga lo devengado en `ub` a `beneficiary_address` completo con `InlineDatum(own_ref)`.
- [ ] `ConfirmStream` y `TransferBeneficiary` actualizan el estado en continuación única (`expect_single_continuation`), permitiendo rotar tanto `new_beneficiary` como `new_beneficiary_stake`.
- [ ] `SplitStream` (`1000 <= split_bps <= 9000`) divide el activo único determinísticamente (`total_a + total_b == total`), preserva `address`, `beneficiary_stake` y `revocable`, exige `reference_script == None` y previene inyección de tokens extra.

---

### [LV-05] Implementar Mercado Secundario Multi-Asset y `MutualEarlySettle` sin Bypass (4 Redeemers)
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `security`
- **Blocked by:** `LV-04`
- **Archivos afectados:** `on-chain/validators/liquivest.ak`

#### Contexto y Alcance
Cerrar las vulnerabilidades críticas detectadas en las 4 operaciones secundarias (`ListForBuyout`, `CancelBuyout`, `BuyoutStream`, `MutualEarlySettle`) y eliminar definitivamente `TopUp` y `AcceptOffer`.

#### Criterios de Aceptación
- [ ] `TopUp` y `AcceptOffer` quedan eliminados del código y del blueprint.
- [ ] `ListForBuyout` verifica `!pause_protocol`, `!revocable`, solvencia on-chain del activo en `lb < end_time`, `deadline <= end_time` (si se especifica), y techo de precio justo `ask_amount <= locked_qty` cuando `(ask_policy, ask_name)` coincide con el activo del stream (y `ask_amount >= 5_000_000` cuando el ask es en ADA).
- [ ] `CancelBuyout` limpia `buyout: None` aún si `pause_protocol == True`.
- [ ] `BuyoutStream` exige `!pause_protocol`, **`Finite(ub)` con `ub <= min(deadline, schedule.end_time)`** (bloquea sniping post-vencimiento con `lb` retroactivo), paga `seller_net` a `beneficiary_address` y `fee` a `params.fee_collector` en `(ask_policy, ask_name)` con `InlineDatum(own_ref)`, y actualiza `(new_beneficiary, new_beneficiary_stake)`.
- [ ] `MutualEarlySettle` exige `!pause_protocol`, `!revocable`, `locker != beneficiary`, **único input del script en la transacción (`only_script_in.output_reference == own_ref`)**, doble autorización `locker` + `beneficiary`, y liquida `seller_net` + `fee` **en el mismo activo del stream** con `settle_amount <= locked_qty` (cierra el bypass de `settle_lovelace = 5 ADA` sobre streams de tokens).
- [ ] `MutualEarlySettle` garantiza además el ahorro del locker: si `savings = locked_qty - settle_amount > 0`, el locker debe recibir al menos `savings` unidades del activo en salidas con credencial de pago igual a `datum.schedule.locker`, `InlineDatum(own_ref)` y sin reference script; si el locker es también el colector se resta `fee` antes de comparar. Con `savings == 0` no se exige salida (VF-26; verificación de la dirección completa en el cliente, VF-29/VF-30).

---

### [LV-06] Suite completa de Unit Tests (`C*` / `R*`) y Property-Based Testing con `aiken-lang/fuzz`
- **Milestone:** `M1: Spec & On-Chain Core`
- **Priority:** `P0`
- **Labels:** `epic:on-chain`, `testing`, `security`
- **Blocked by:** `LV-05`
- **Archivos afectados:** `on-chain/aiken.toml`, `on-chain/Justfile`, `on-chain/lib/liquivest/rules.test.ak`, `on-chain/validators/claim_revoke.test.ak`, `on-chain/validators/market_settle.test.ak`, `on-chain/validators/split.test.ak`, `on-chain/validators/properties.test.ak`

#### Contexto y Alcance
Alcanzar cobertura formal equivalente a auditoría pre-Mainnet, nombrando cada test según los ítems `C*`, `R*` y `P*` de `spec/liquivest.md` y midiendo el peso final del script compilado.

#### Criterios de Aceptación
- [ ] `on-chain/aiken.toml` incorpora `aiken-lang/fuzz` `v3.0.0`.
- [ ] Todos los casos `C*` (aceptación) y `R*` (rechazo adversarial: sniping post-vencimiento, stake key ajeno, faltante de 1 unidad en fee/payout, doble input en `MutualEarlySettle`, token spam) tienen su test unitario dedicado.
- [ ] `rules.test.ak` y `properties.test.ak` implementan al menos 10 propiedades fuzzed (`P*`) sobre montos, tiempos y transacciones generadas completas.
- [ ] `on-chain/Justfile` agrega receta `pbt` (`aiken check --max-success 1000`) y `fmt-check` (`aiken fmt --check`).
- [ ] `just -f on-chain/Justfile build` y `test` pasan sin warnings y el tamaño de `stream.spend` en `blueprint/plutus.json` queda documentado y reducido respecto a los `8,912 bytes` iniciales.

---

## Milestone 2: SDK Off-Chain, CIP-33, `SmartWalletTreasury` y Attack Tests

### [LV-07] Actualizar `ProtocolSettings` off-chain para Multisig, `Address` completo y Timelock Mainnet
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P0`
- **Labels:** `epic:off-chain`, `security`
- **Blocked by:** `LV-02`
- **Archivos afectados:** `off-chain/src/settings.ts`, `off-chain/src/settings.test.ts`

#### Contexto y Alcance
Adaptar `settings.ts` para gobernanza real de Mainnet: administración vía Multisig (`Script` o `VerificationKey`), `feeCollector` como dirección bech32 completa y bloqueo de `applyDelay < 24h` en despliegues de Mainnet.

#### Criterios de Aceptación
- [ ] `SettingsDeployment` acepta `authCredential: Credential` (`key` o `script` Multisig Nativo, manteniendo retrocompatibilidad de lectura si se provee).
- [ ] `LiquiVestParams.feeCollector` se codifica y decodifica hacia/desde Plutus `Address` completo (`addressToData` / decoder CBOR con payment + stake credential).
- [ ] `launchSettings` rechaza configuraciones con `network === "mainnet"` si `applyDelay < 86_400_000` (24 horas).
- [ ] `settings.test.ts` prueba round-trip CBOR completo para direcciones enterprise, base (con stake key) y direcciones de script Multisig.

---

### [LV-08] Actualizar `LiquiVestContract` al ABI de 10 redeemers, CIP-33 Reference Script y Multisig Nativo
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P0`
- **Labels:** `epic:off-chain`
- **Blocked by:** `LV-05`, `LV-07`
- **Archivos afectados:** `off-chain/src/contract.ts`, `off-chain/src/contract.test.ts`, `off-chain/src/cli.ts`, `off-chain/src/index.ts`

#### Contexto y Alcance
Sincronizar el SDK TypeScript con el nuevo validador, eliminar el gasto de ~0.40 ADA por transacción adjuntando `stream.spend` vía **CIP-33 Reference Script**, y permitir que tanto wallets normales como Multisigs Nativos operen como `locker` o `beneficiary`.

#### Criterios de Aceptación
- [ ] `LiquiVestContract` acepta `referenceScriptUtxo?: { txHash: string; outputIndex: number }` (o UTxO resuelto) y construye los spends referenciando el script on-chain (0 bytes inline), con fallback automático al script inline si no se configura (para tests unitarios rápidos).
- [ ] Método `deployReferenceScript()` disponible en SDK y comando `deploy-ref-script` en `cli.ts`.
- [ ] Se eliminan `topUp` y `acceptOffer`; se actualizan `createStream` / `createBatchStreams` (1 activo de vesting por UTxO + `beneficiaryStake`), `listForBuyout` (moneda `ADA` o token + `deadline <= endTime`), `buyoutStream` (`until <= min(deadline, endTime)`) y `mutualEarlySettle` (liquidación y fee en el activo del stream).
- [ ] Se elimina la restricción `beneficiary.kind !== "key"` permitiendo adjuntar testigo de `nativeScript` para Multisigs Nativos N-de-M.
- [ ] `contract.test.ts` cubre constructores CBOR, cálculo `ceil` de fees en ADA y `USDM`, validaciones previas, `createBatchStreams` y uso de CIP-33 Reference Script.

---

### [LV-09] Corregir bug de `locker` y blindar `SmartWalletTreasury` con 3 reglas de `contracts-library`
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P0`
- **Labels:** `epic:off-chain`, `security`
- **Blocked by:** `LV-08`
- **Archivos afectados:** `off-chain/src/treasury.ts`, `off-chain/src/treasury.test.ts`

#### Contexto y Alcance
Corregir el bug en `treasury.ts` donde `locker` se fijaba a `Script(walletScriptHash)` (dejando imposibles `ConfirmStream`, `Revoke`, `Cancel` y `MutualEarlySettle`), y reemplazar la regla única `lovelaceSpendingLimit` por custodia institucional completa.

#### Criterios de Aceptación
- [ ] Los streams financiados desde `SmartWalletTreasury` graban `locker = admin` (la credencial Admin/Multisig del DAO).
- [ ] La tesorería registra e invoca 3 withdrawal scripts de `@contracts-library/meshjs`:
  1. `fullRecipientAllowListScript`: solo permite pagar a la dirección `LiquiVest` con el `StakeCredential` del DAO.
  2. `recipientDatumCheckScript`: verifica que el datum del output fije `locker == admin`.
  3. `feeCapScript`: acota la comisión máxima de red pagada por la tesorería.
- [ ] El builder calcula el fee exacto en dos pasos (sin generar output de vuelto hacia una dirección fuera de la allow-list) y soporta fondear streams tanto en `ADA` como en tokens (`USDM`).
- [ ] `treasury.test.ts` verifica derivación determinista de scripts, balanceo exacto y rechazo ante destinatarios o `locker` inválidos.

---

### [LV-10] Implementar `strict-provider.ts` y `signed-request.ts` (autenticación CIP-8 compartida)
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P1`
- **Labels:** `epic:off-chain`, `security`
- **Blocked by:** `LV-08`
- **Archivos afectados:** `off-chain/src/strict-provider.ts`, `off-chain/src/strict-provider.test.ts`, `off-chain/src/signed-request.ts`, `off-chain/src/signed-request.test.ts`, `off-chain/src/node.ts`

#### Contexto y Alcance
Evitar que fallos de red/timeouts de Mesh (`fetchAddressUTxOs` devolviendo `[]` en `catch`) engañen al CLI, servidor o UI, y estandarizar el formato de peticiones firmadas con CIP-8 entre navegador, CLI y backend.

#### Criterios de Aceptación
- [ ] `strictUtxoReads(provider)` intercepta errores HTTP (401/403/429/5xx) y timeouts (`PROVIDER_TIMEOUT_MS = 30_000`), lanzando excepciones claras en lugar de retornar `[]`.
- [ ] `signed-request.ts` construye y serializa mensajes canónicos con `action`, `network`, `timestamp`, `nonce` y `sha256(body)` sin dependencias exclusivas de Node en el entrypoint browser.
- [ ] Tests unitarios cubren respuestas 500, timeouts colgados, firmas válidas y alteración de payload.

---

### [LV-11] Implementar verificador anti-drain de CBOR (`verify-settlement.ts`) para `MutualEarlySettle`
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P0`
- **Labels:** `epic:off-chain`, `security`
- **Blocked by:** `LV-08`
- **Archivos afectados:** `off-chain/src/verify-settlement.ts`, `off-chain/src/verify-settlement.test.ts`

#### Contexto y Alcance
Antes de que la contraparte co-firme un CBOR de `MutualEarlySettle` (y antes de que el servidor lo almacene), se debe inspeccionar criptográficamente el cuerpo de la transacción contra los UTxOs reales en cadena.

#### Criterios de Aceptación
- [ ] `verifySettlementTx` decodifica la transacción CBOR y valida contra los inputs resueltos on-chain:
  - Gasta exactamente el `streamUtxo` acordado y ningún otro script input.
  - No incluye ningún input ni UTxO de colateral perteneciente a la contraparte que va a co-firmar.
  - No contiene certificados (impide desregistrar/redelegar stake key de la contraparte), retiros no autorizados, minteos/quemas ni votos/propuestas de gobernanza.
  - Verifica que los outputs paguen `>= seller_net` a `beneficiary_address` completo, `>= fee` a `fee_collector` completo, y que el remanente descontado regrese íntegramente a `locker`.
- [ ] `verify-settlement.test.ts` prueba una oferta honesta y al menos 8 mutaciones maliciosas (drenaje de UTxO del co-firmante, colateral robado, certificado oculto, minteo, desvío del ahorro del DAO, subpago de 1 unidad).

---

### [LV-12] Suite E2E y Test de Ataque Real contra Nodo Cardano (`attack.integration.test.ts`)
- **Milestone:** `M2: Off-Chain SDK, CIP-33 & Treasury`
- **Priority:** `P0`
- **Labels:** `epic:off-chain`, `testing`, `security`
- **Blocked by:** `LV-06`, `LV-09`, `LV-11`
- **Archivos afectados:** `off-chain/src/contract.integration.test.ts`, `off-chain/src/treasury.integration.test.ts`, `off-chain/src/attack.integration.test.ts`, `off-chain/vitest.config.ts`

#### Contexto y Alcance
Probar en una red Yaci DevKit real tanto el ciclo completo con CIP-33 Reference Script como transacciones maliciosas construidas a mano con `exUnits` fijos (saltando el evaluator local) para demostrar que **el propio nodo Cardano** las rechaza.

#### Criterios de Aceptación
- [ ] `vitest.config.ts` desactiva paralelismo de archivos contra el faucet de Yaci (`fileParallelism: false`) para evitar colisiones de top-up.
- [ ] `contract.integration.test.ts` ejecuta el ciclo completo con CIP-33 Reference Script tanto en ADA como en un token de prueba (`tUSDM`): `Create -> Split -> Confirm -> Partial Claim -> List -> Buyout -> Revoke -> MutualEarlySettle`.
- [ ] `treasury.integration.test.ts` prueba creación de `SmartWalletTreasury`, fondeo de stream con `locker == admin`, `Revoke`/`Confirm` posterior por el admin, y rechazo al intentar enviar fondos fuera de `LiquiVest`.
- [ ] `attack.integration.test.ts` envía al nodo transacciones forjadas (sin evaluator) intentando: (1) omitir fee en `MutualEarlySettle` de `tUSDM`, (2) comprar en `BuyoutStream` tras `end_time` con `lb` retroactivo, (3) pagar `Revoke` a stake key ajeno, confirmando que el nodo rechaza las 3 por fallo de script y acepta la transacción honesta equivalente.

---

## Milestone 3: Servidor Backend en VPS con SQLite

### [LV-13] Crear paquete `server/` (Node 22+ / Hono + `node:sqlite`) con esquema SQLite y configuración multi-red
- **Milestone:** `M3: VPS Backend & Co-Sign Hand-off`
- **Priority:** `P1`
- **Labels:** `epic:server`
- **Blocked by:** `LV-10`
- **Archivos afectados:** `server/package.json`, `server/tsconfig.json`, `server/Justfile`, `server/.env.example`, `server/src/config.ts`, `server/src/db.ts`, `server/src/index.ts`

#### Contexto y Alcance
Levantar el backend ligero para el VPS (`liquivest.orioncrea.com`) usando `node:sqlite` nativo de Node 22+ (cero compilación C++ en Windows o Linux) y perfiles separados para `mainnet` y `preprod`.

#### Criterios de Aceptación
- [ ] `db.ts` inicializa SQLite en modo WAL con tablas `used_nonces`, `settlements` y `demo_state`, con limpieza automática de nonces expirados.
- [ ] `config.ts` carga configuración independiente para `mainnet` y `preprod` (URLs y API keys de Kupo / Demeter / Blockfrost / Koios, hashes de despliegue y flag opcional `LIQUIVEST_DEMO_MNEMONIC` exclusivo de `preprod`).
- [ ] `server/Justfile` expone `build`, `test`, `dev` y `clean` cumpliendo las reglas de componentes del repositorio.

---

### [LV-14] Implementar Proxy `/api/provider/:network/*` e Indexador Paginado `/api/streams/:network`
- **Milestone:** `M3: VPS Backend & Co-Sign Hand-off`
- **Priority:** `P0`
- **Labels:** `epic:server`, `security`
- **Blocked by:** `LV-13`
- **Archivos afectados:** `server/src/routes/provider.ts`, `server/src/routes/streams.ts`

#### Contexto y Alcance
Ocultar el 100% de las API keys de infraestructura en el servidor y resolver el descubrimiento global de streams a través de cualquier `StakeCredential` de distintas DAOs con paginación completa.

#### Criterios de Aceptación
- [ ] `/api/provider/:network/*` valida la ruta con whitelist estricta, limita el tamaño del body (`<= 512 KB`), inyecta headers de autenticación en servidor y aplica timeout de 30s.
- [ ] `/api/streams/:network` descubre todos los UTxOs no gastados bajo `Script(liquivest_hash)` soportando orden de prioridad configurable: (1) Kupo `/matches/{script_hash}/*?unspent`, (2) Blockfrost/Demeter `/addresses/{script_bech32}/utxos` recorriendo todas las páginas, (3) Koios `/credential_utxos` paginado.
- [ ] Si el proveedor upstream falla o da timeout, responde HTTP `502`/`503` explícito (jamás devuelve `200 []` falso).

---

### [LV-15] Implementar API de Hand-off `/api/settlements/:network` con autenticación CIP-8 y `verifySettlementTx`
- **Milestone:** `M3: VPS Backend & Co-Sign Hand-off`
- **Priority:** `P0`
- **Labels:** `epic:server`, `security`
- **Blocked by:** `LV-11`, `LV-13`
- **Archivos afectados:** `server/src/auth/cip8.ts`, `server/src/routes/settlements.ts`

#### Contexto y Alcance
Habilitar la coordinación segura entre 2 partes (`locker` y `beneficiary`) para `MutualEarlySettle` mediante verificación criptográfica CIP-8 (`COSE_Sign1`) y validación on-chain de la transacción propuesta.

#### Criterios de Aceptación
- [ ] `cip8.ts` verifica firmas CIP-8 reales, comprueba correspondencia de clave/credencial, ventana de frescura (`<= 5 min`) y consume un nonce único en SQLite (`401` si es inválida/expirada/reusada, `403` si firma la wallet equivocada).
- [ ] `settlements.ts` implementa las transiciones `requested -> offered -> completed` y `cancelled` con límites por wallet (`429` ante abuso).
- [ ] Al recibir una transición `offered` con CBOR parcialmente firmado, resuelve los inputs en cadena y ejecuta `verifySettlementTx`; si el CBOR intenta tocar fondos/colateral de la contraparte o no cuadra con los montos, lo rechaza con `400`.

---

### [LV-16] Endpoints de Sandbox `/api/demo/:action` (solo Preprod) y Suite de Tests de `server/`
- **Milestone:** `M3: VPS Backend & Co-Sign Hand-off`
- **Priority:** `P1`
- **Labels:** `epic:server`, `testing`
- **Blocked by:** `LV-14`, `LV-15`
- **Archivos afectados:** `server/src/routes/demo.ts`, `server/src/server.test.ts`

#### Contexto y Alcance
Permitir que cualquier DAO o inversor pruebe LiquiVest en `Preprod Sandbox` en minutos con una sola wallet nueva, manteniendo bloqueo absoluto en `Mainnet`.

#### Criterios de Aceptación
- [ ] En `network === "mainnet"` (o cuando `LIQUIVEST_DEMO_MNEMONIC` no está definido), todas las rutas `/api/demo/*` responden `404` y `/api/config` reporta `demoEnabled: false`.
- [ ] En `preprod`, soporta `POST /api/demo/fund` (envía tADA + UTxO puro de 5 tADA para colateral + `tUSDM`), `POST /api/demo/stream` (crea stream demo hacia la wallet conectada) y `POST /api/demo/settle` (actúa como contraparte en `MutualEarlySettle`), con lock de concurrencia, reserva de UTxOs en vuelo y tope diario en SQLite.
- [ ] `server.test.ts` prueba con Vitest: validación CIP-8 real (incluyendo replay attacks), máquina de estados de settlements, rechazo de CBOR malicioso, proxy whitelist, bloqueo `404` de demo en Mainnet y topes diarios del faucet.

---

## Milestone 4: Frontend Mainnet, Sandbox `/try` y Suite de Tests

### [LV-17] Aislamiento duro `Mainnet` vs `Preprod Sandbox`, cliente Proxy y filtro `live-utxos.ts`
- **Milestone:** `M4: Frontend Mainnet & Sandbox`
- **Priority:** `P0`
- **Labels:** `epic:frontend`, `security`
- **Blocked by:** `LV-14`
- **Archivos afectados:** `frontend/src/App.tsx`, `frontend/src/provider.ts`, `frontend/src/live-utxos.ts`, `frontend/.env.example`, `frontend/vite.config.ts`

#### Contexto y Alcance
Eliminar el bloqueo hardcodeado `netId === 0` en `App.tsx` (que hoy impide operar en Mainnet), quitar cualquier exposición de API keys `VITE_*` en el navegador y filtrar UTxOs gastados que Lace/Eternl siguen reportando en caché.

#### Criterios de Aceptación
- [ ] `App.tsx` incorpora selector explícito `Mainnet` (`expectedNetworkId = 1`) vs `Preprod Sandbox` (`expectedNetworkId = 0`), mostrando banner visual inequívoco y bloqueando toda construcción/firma si `wallet.getNetworkId() !== expectedNetworkId`.
- [ ] `provider.ts` enruta todas las llamadas al backend `/api/provider/:network` y `/api/streams/:network`; `frontend/.env.example` no contiene ninguna variable `VITE_*_API_KEY`.
- [ ] `live-utxos.ts` envuelve la wallet CIP-30 filtrando UTxOs ya gastados contra la cadena antes de invocar `TxBuilder`, evitando errores `BadInputsUTxO` y fallos falsos de colateral en Lace.

---

### [LV-18] UI de Co-Firma en 2 Pasos para `MutualEarlySettle`, Orderbook Multi-Asset y Soporte Multisig
- **Milestone:** `M4: Frontend Mainnet & Sandbox`
- **Priority:** `P0`
- **Labels:** `epic:frontend`
- **Blocked by:** `LV-15`, `LV-17`
- **Archivos afectados:** `frontend/src/components/StreamsTab.tsx`, `frontend/src/components/FactoringMarketTab.tsx`, `frontend/src/components/CreateStreamTab.tsx`, `frontend/src/components/SmartWalletTab.tsx`, `frontend/src/components/GovernanceTab.tsx`

#### Contexto y Alcance
Reemplazar el flujo roto de 1 sola firma en `MutualEarlySettle` por el hand-off real de 2 partes, habilitar cotización/compra en `ADA` o `USDM` en el orderbook, y alinear creación, tesorería y gobernanza con el nuevo ABI.

#### Criterios de Aceptación
- [ ] `CreateStreamTab.tsx` crea streams de 1 activo por UTxO (o lotes multi-stream con `createBatchStreams` / CSV) preservando `beneficiary_stake`.
- [ ] `StreamsTab.tsx` implementa el flujo completo de `MutualEarlySettle`:
  1. Solicitar liquidación o publicar oferta firmada parcialmente (`signTx(cbor, true)` + firma CIP-8).
  2. Vista de revisión para la contraparte que ejecuta `verifySettlementTx` en el navegador, muestra neto a recibir, ahorro liberado y fee, co-firma y envía la transacción.
- [ ] `FactoringMarketTab.tsx` muestra y filtra listings tanto en `ADA` como en tokens (`USDM`), validando `deadline` y calculando rendimiento implícito cuando el ask y el stream comparten activo.
- [ ] `SmartWalletTab.tsx` y `GovernanceTab.tsx` reflejan `locker == admin` con las 3 reglas de custodia y `feeCollector` como `Address` completo / Multisig.

---

### [LV-19] Flujo guiado `/try` en `Preprod Sandbox` y Suite de Tests de `frontend/` (`frontend/Justfile` + Vitest)
- **Milestone:** `M4: Frontend Mainnet & Sandbox`
- **Priority:** `P1`
- **Labels:** `epic:frontend`, `testing`
- **Blocked by:** `LV-16`, `LV-18`
- **Archivos afectados:** `frontend/Justfile`, `frontend/package.json`, `frontend/vitest.config.ts`, `frontend/src/components/TrySandboxTab.tsx`, `frontend/src/__tests__/*`

#### Contexto y Alcance
Ofrecer onboarding guiado en 5 minutos para nuevas DAOs/compradores cuando el selector está en `Preprod Sandbox`, y dotar al frontend (que hoy tiene 0 tests) de verificación automatizada completa.

#### Criterios de Aceptación
- [ ] `TrySandboxTab.tsx` aparece únicamente en `Preprod Sandbox` cuando `/api/config` indica `demoEnabled: true`, guiando con checklist vivo: obtener fondos de prueba (`tADA` + colateral + `tUSDM`), recibir un stream demo, dividir/confirmar, y probar liquidación anticipada con la contraparte demo.
- [ ] `frontend/Justfile` expone `build`, `test` (`tsc --noEmit` + `vitest run`), `dev` y `clean`.
- [ ] Suite Vitest en `frontend/` con cobertura de `live-utxos`, cálculos de yield/split/fees, manejo amigable de errores CIP-30, estados de co-firma y render offline de todas las pestañas (incluyendo que `/try` jamás se renderice en modo `Mainnet`).

---

## Milestone 5: CI/CD, Anti-Drift, Despliegue en VPS y Lanzamiento a Mainnet

### [LV-20] Endurecer `Justfile` raíz (`check-versions`, `CARDANO_INIT_REQUIRE_DEVNET`) y GitHub Actions (`ci.yml` + `devnet.yml`)
- **Milestone:** `M5: CI/CD, Preprod Gate & Mainnet Launch`
- **Priority:** `P0`
- **Labels:** `epic:devops`, `testing`
- **Blocked by:** `LV-12`, `LV-16`, `LV-19`
- **Archivos afectados:** `Justfile`, `.github/workflows/ci.yml`, `.github/workflows/devnet.yml`, `AGENTS.md`

#### Contexto y Alcance
Garantizar que ningún cambio pueda fusionarse si desalinea versiones de `contracts-library`, rompe formato de Aiken, falla un test en cualquiera de los 4 paquetes (`on-chain`, `off-chain`, `server`, `frontend`) o salta silenciosamente el devnet E2E.

#### Criterios de Aceptación
- [ ] `Justfile` raíz incluye `check-versions` (verifica coincidencia exacta de `contracts-library` entre `on-chain/aiken.toml`, `on-chain/aiken.lock`, `off-chain/package*.json` y `frontend/package*.json`), agrega `build-server`/`test-server` y `test-frontend` a `just build` y `just test`, y activa `CARDANO_INIT_REQUIRE_DEVNET=1` por defecto (documentando cómo omitirlo explícitamente en desarrollo local).
- [ ] `.github/workflows/ci.yml` ejecuta en cada push/PR: `just check-versions`, `aiken fmt --check`, `just build`, `just test-on-chain`, `just test-off-chain`, `just test-server` y `just test-frontend`.
- [ ] `.github/workflows/devnet.yml` instala y cachea `@bloxbean/yaci-devkit@0.12.0` y ejecuta `just test-integration` con `CARDANO_INIT_REQUIRE_DEVNET=1` (incluyendo los attack tests).

---

### [LV-21] Registro anti-drift (`deployments/preprod.json` + `deployment.test.ts`) y Redeploy E2E en Preprod
- **Milestone:** `M5: CI/CD, Preprod Gate & Mainnet Launch`
- **Priority:** `P0`
- **Labels:** `epic:devops`, `epic:off-chain`, `security`
- **Blocked by:** `LV-20`
- **Archivos afectados:** `deployments/preprod.json`, `deployments/mainnet.json`, `off-chain/src/deployment.test.ts`, `docs/deployment.md`, `README.md`

#### Contexto y Alcance
Desplegar la versión final candidata a producción en Cardano Preprod (incluyendo su UTxO CIP-33 Reference Script), validar todos los flujos con wallets reales (Lace / Eternl / Multisig) y bloquear cualquier drift accidental del código compilado.

#### Criterios de Aceptación
- [ ] Se despliegan en Preprod: `Settings` (con Multisig y `applyDelay`), el UTxO **CIP-33 Reference Script** de `stream.spend`, y una `SmartWalletTreasury` con las 3 reglas activas; todos los parámetros, hashes y `txHash` quedan grabados en `deployments/preprod.json`.
- [ ] `off-chain/src/deployment.test.ts` recompila/verifica offline que el hash del blueprint `stream.spend`, las políticas de `Settings` y los scripts de `SmartWalletTreasury` coinciden bit a bit con `deployments/preprod.json` (y `deployments/mainnet.json` una vez poblado).
- [ ] `docs/deployment.md` documenta la tabla completa de transacciones verificadas en Preprod, costos reales medidos en ExUnits/ADA (con CIP-33) y el procedimiento exacto de despliegue repetible.
- [ ] El redespliegue usa el hash nuevo de `stream.spend` `12d05dba…` (`12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`, 9 096 bytes); el despliegue público actual sigue con el esquema anterior hasta LV-21.

---

### [LV-22] Despliegue en VPS (`liquivest.orioncrea.com`), Revisión Adversarial / Auditoría y Ceremonia Mainnet
- **Milestone:** `M5: CI/CD, Preprod Gate & Mainnet Launch`
- **Priority:** `P0`
- **Labels:** `epic:devops`, `security`
- **Blocked by:** `LV-21`
- **Archivos afectados:** `deploy/nginx/liquivest.conf`, `deploy/systemd/liquivest-server.service`, `docs/audit-package.md`, `deployments/mainnet.json`

#### Contexto y Alcance
Puesta en producción de la infraestructura en el VPS, cierre de revisión adversarial independiente / auditoría externa Plutus V3 y ceremonia Multisig de lanzamiento en **Cardano Mainnet**.

#### Criterios de Aceptación
- [ ] Configuración lista y verificada en `deploy/` para Nginx (TLS, headers de seguridad, rate-limiting por IP en `/api/*`, servicio de estáticos de `frontend/dist`) y `systemd` para `liquivest-server` con backup diario automatizado de SQLite (`sqlite3 .backup`).
- [ ] Revisión adversarial independiente completada sobre `on-chain/` y `verify-settlement.ts` sin hallazgos críticos/altos abiertos, más paquete de auditoría (`docs/audit-package.md`) preparado con spec `I/C/R/P`, hashes de commit y reproducción determinista.
- [ ] Ceremonia en **Cardano Mainnet**: despliegue de `Settings` controlado por Multisig N-de-M con `applyDelay >= 86_400_000` (24–72h) y `fee_collector` Multisig, publicación del UTxO CIP-33 Reference Script de `stream.spend`, registro en `deployments/mainnet.json` verificado por `deployment.test.ts`, y smoke test real en Mainnet (`CreateStream` -> `Claim`).

---

## Estado de implementacion (actualizado 2026-12-17, sesion frontend)

> Nota: esta seccion documenta cambios hechos en esta sesion. No se toco `on-chain/` ni el ABI.

### LV-17 (parcial / en arbol)
- Alineacion frontend al ABI/off-chain actual (drift corregido, `cd frontend && npx tsc --noEmit` pasa):
  - `frontend/src/utils.ts`, `frontend/src/components/FactoringMarketTab.tsx`: `buyoutAsk` -> `buyout: BuyoutTerms` (`askAmount`, `askPolicy/askName`, `deadline`), filtros de solvencia/deadline actualizados.
  - `frontend/src/components/StreamsTab.tsx`: eliminado Top-Up (ya no existe en contrato); `listForBuyout` usa firma plana actual; `transferBeneficiary` envia `newBeneficiaryStake`; `mutualEarlySettle` envia `lockerAddress` + `settleAmount`.
  - `frontend/src/components/CreateStreamTab.tsx`: usa `asset` (singular) en vez de `assets`.
  - `frontend/src/components/SmartWalletTab.tsx`: adaptado a `SmartWalletTreasury` actual (`liquivestScriptHash`/`liquivestStreamAddress`/`maxFeeLovelace`, `mintWalletToken(seed)`, firmas vigentes). Requiere configurar address/hash del stream destino para construir la boveda.
- Ya presente/confirmado en codigo LV-17: selector explicito `Mainnet`/`Preprod Sandbox` + banner + bloqueo build/firma por mismatch de red (`frontend/src/App.tsx`); provider solo por proxy backend (`frontend/src/provider.ts`, `/api/provider/:network`, `/api/streams/:network`); sin `VITE_*_API_KEY` (`frontend/.env.example`); filtro de UTxOs gastados/colateral vivo (`frontend/src/live-utxos.ts`); proxy `/api` en `frontend/vite.config.ts`.
- Pendiente: smoke manual E2E en Preprod/Mainnet selector + validacion UX completa.

### LV-18 (parcial / en arbol)
- Nuevo `frontend/src/settlements.ts`: cliente de handoff `/api/settlements/:network` con firma CIP-8 canonica (`buildSignedRequest` de `liquivest-off-chain`, browser-safe) + firma CIP-30 `wallet.signData(messageHex, address)`. Envia headers `x-liquivest-signature`, `x-liquivest-key`, `x-liquivest-message-hex`. Acciones: request/offer/complete/cancel/get.
- `frontend/src/components/StreamsTab.tsx`: drawer de MutualEarlySettle convertido a flujo real de 2 pasos (estado por stream):
  1. Locker solicita settlement firmado (servidor valida party/stream/monto/locker).
  2. Contraparte construye tx (`contract.mutualEarlySettle`), firma parcialmente en wallet (`signTx`, partial) y oferta; el servidor verifica la tx (`verifySettlementTx`) antes de guardarla.
  3. Locker obtiene oferta, ejecuta verificacion local de seguridad (`verifySettlementTx` con `feeCollectorAddress`/`buyoutFeeBps` de settings; si la verificacion no esta disponible por falta de datos de cadena, aborta y no firma; si falla, aborta), verifica que la tx no gaste UTxOs propios (`assertNoOwnInputs`), co-firma, envia (`submitTx`) y marca complete (el servidor exige tx id igual al ofrecido). Cancelacion disponible para ambas partes.
- `frontend/src/App.tsx`: pasa `wallet`, `provider`, `apiBase`, `feeCollectorAddress`, `onStatus` a `StreamsTab`.
- Orderbook multi-asset (base): `frontend/src/components/FactoringMarketTab.tsx` muestra listados con ask en token (etiqueta de token) y no fabrica APR/descuento para asks no-ADA; asks ADA mantienen APR/descuento/ganancia.
- Pendiente LV-18: smoke E2E real en Preprod con 2 wallets (comportamiento de `signTx` parcial varia por wallet), UX de revision detallada de tx ofrecida (mostrar desglose completo antes de co-firmar), y soporte multisig completo en UI (el contrato lo contempla; handoff actual autentica por key hash CIP-8).

### VF-25 (aplicado)
- `frontend/src/components/StreamsTab.tsx` + `frontend/src/settlement-guards.ts`: la co-firma ya no continua si falta `feeCollectorAddress`, si `verifySettlementTx` falla (incluido `unavailable`), o si el locker devuelto por el servidor no coincide con la wallet conectada. Se usa la direccion conectada como `lockerAddress` en la verificacion local y se bloquea la firma si la tx gasta UTxOs propios del co-firmante.

### Verificacion ejecutada
- `cd frontend && npx tsc --noEmit` OK
- `cd server && npx vitest run` OK (10 archivos, 84 tests) - ejecutado en esta sesion.
- `cd off-chain && npm test` OK (64 passed, 3 skipped) - ejecutado antes en esta sesion (sin cambios off-chain posteriores).
