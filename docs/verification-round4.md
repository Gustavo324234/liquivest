# Cuarta ronda de verificación (2026-12-16): VF-14, VF-15 y backend LV-13..LV-17

Alcance: lectura de código (`server/src/**`, `off-chain/src/verify-settlement*.ts`, `spec/`) más ejecución de `tsc` y `vitest` del paquete `off-chain`. Los tests del paquete `server` NO se ejecutaron en esta ronda (la herramienta de comandos dejó de responder). El frontend de LV-17 no se revisó.

## 1. Resultado

| Ítem | Estado | Evidencia |
|---|---|---|
| VF-14 | OK | `buildRawTxCbor` admite `constr` por redeemer; el test usa un redeemer `withdrawal` en el índice 1 con `Constr 9` y el monto correcto, y el spend del stream sale como "falta redeemer spend". Sin el filtro por propósito el test fallaría. |
| VF-15 | OK | T8 y la fila "Protocol Admin" corregidas, encabezado `R1`-`R37` en `spec/liquivest.md` y `spec/README.md`. Codificación UTF-8 correcta (2 `§`, 0 caracteres de reemplazo). |
| Off-chain | OK | `tsc` limpio, `vitest`: 64 pasan, 3 omitidos (integración); `verify-settlement.test.ts` tiene 23 tests. |
| On-chain | Sin cambios | Sin diferencias en `on-chain/` desde `d014246`. |
| Git | Pendiente | Sin commitear: `verify-settlement.test.ts`, `spec/README.md`, `spec/liquivest.md`, `docs/verification-round3.md`. |
| Backend LV-13..LV-16 | Implementado y commiteado (`790c293`, `151de5f`, `5bfaa12`); LV-17 frontend en `9c885fc` | Revisado por lectura; hay un fallo de seguridad y varios huecos (VF-16..VF-21). |
| Frontend LV-17/LV-18 (esta sesión) | Parcial, en árbol (sin commit) | Alineado al ABI/off-chain actual (sin tocar `on-chain/`): `buyout`/`BuyoutTerms`, sin Top-Up, `mutualEarlySettle` con `lockerAddress`, `listForBuyout`/`transferBeneficiary`/create-asset actualizados; `SmartWalletTab` adaptado a `SmartWalletTreasury` actual. LV-18: nuevo `frontend/src/settlements.ts` (CIP-8 + `wallet.signData`) y flujo 2-pasos MutualEarlySettle en `StreamsTab` (request/offer/complete/cancel, verify local `verifySettlementTx` antes de co-firmar cuando hay `feeCollector`). Orderbook muestra asks en token (sin APR fabricado). `cd frontend && npx tsc --noEmit` OK. Falta smoke E2E preprod 2-wallets y soporte multisig completo en UI. |
| VF-13 | Pendiente | Sigue sin existir `docs/lv12-evidence.txt`. |

Lo que sí está bien en el backend: `consumeNonce` es un `INSERT` atómico; la verificación CIP-8 comprueba algoritmo, firma Ed25519, clave contra dirección de la cabecera protegida y red; el firmante se resuelve desde el datum on-chain; `feeCollector`, `buyoutFeeBps` y `settleAmount` no vienen del body; `lockerAddress` se valida contra el datum y de nuevo dentro de `verifySettlementTx`; el proxy usa whitelist exacta y oculta los errores 401/403/5xx del proveedor; el indexador devuelve 502/503 en vez de resultados parciales; el demo es solo Preprod y devuelve 404 en mainnet.

Regla común: no tocar `on-chain/` ni el ABI. Cada ticket termina con `npm test` en `server/` (y en `off-chain/` si se toca) en verde.

---

## VF-16 (P0) `fetchSettings` en Blockfrost no comprueba el NFT de Settings

Archivo: `server/src/chain.ts`, función `blockfrostFetchSettings` (+ `chain.test.ts`).

Problema: la consulta usa `addresses/{addr}/utxos?unit=...&page=1&count=10`. El filtro correcto de Blockfrost va en la ruta (`addresses/{addr}/utxos/{unit}`); con el parámetro de consulta lo normal es que se ignore. Además el bucle devuelve el primer UTxO que tenga datum, sin comprobar que contenga el NFT. Cualquiera puede crear en la dirección de Settings un UTxO señuelo con un datum válido (colector y comisión a su gusto), y el servidor lo tomaría como Settings real. Las rutas de Kupo y Koios sí comprueban el NFT.

Cambios:
1. En `blockfrostFetchSettings`, pedir `${indexer.url}/addresses/${network.settingsAddress}/utxos/${unit}?page=1&count=10`.
2. Mapear los resultados y quedarse solo con los que tengan `unit` en `output.amount` y `plutusData`. Si no queda ninguno, lanzar `ChainUnavailableError("Settings UTxO was not found", 502)`.
3. Aplicar la misma regla "exactamente un UTxO con el NFT" en las tres rutas (Kupo, Blockfrost, Koios): si hay más de uno, lanzar `ChainUnavailableError("Settings NFT found in more than one UTxO", 502)`.

Tests nuevos en `chain.test.ts` (con `fetchImpl` simulado):
- Blockfrost devuelve primero un UTxO señuelo con datum válido y sin NFT, y después el real: debe devolverse el real.
- Solo señuelo: error 502.
- Dos UTxOs con NFT: error 502.
- La URL pedida contiene `/utxos/<policy+tokenName>`.
- Casos equivalentes para Kupo y Koios.

---

## VF-17 (P1) Comprobar que el stream está en el script de LiquiVest

Archivo: `server/src/routes/settlements.ts` (rutas `POST /api/settlements/:network` y `.../offer`) (+ `settlements.test.ts`).

Problema: el servidor acepta cualquier UTxO cuyo datum decodifique como `StreamDatum`, aunque esté en una dirección que no es el script de LiquiVest. Un atacante puede fabricar "streams" falsos y abrir settlements sobre ellos.

Cambios:
1. Tras `resolveStreamUtxo`, comprobar con `extractAddressCredentials(streamUtxo.output.address)` que la credencial de pago es de tipo script y su hash (en minúsculas) es igual a `netConfig.scriptHash`. Si no, responder 400 `"UTxO is not a LiquiVest stream"`.
2. Hacerlo antes de la comprobación de firmante y antes de crear la fila.

Tests nuevos: UTxO con datum válido en una dirección de clave y en otro script: 400 en `request` y en `offer`; stream real: pasa.

Nota para LV-18: el cliente debe hacer la misma comprobación con el hash de `deployments/<red>.json`.

---

## VF-18 (P1) Limitación de tasa y caché

Archivos: nuevo `server/src/ratelimit.ts`, `server/src/index.ts`, `server/src/routes/streams.ts`, `server/src/chain.ts` (+ tests).

Problema: no hay ningún límite en el servidor. El proxy `/api/provider/*` y `GET /api/streams/:network` consumen la cuota del proveedor (la lectura de streams puede hacer hasta 100 páginas más una consulta de datum por UTxO) y `POST /api/settlements/*` consulta la cadena antes de comprobar si el firmante es parte. Con una clave Ed25519 recién generada cualquiera pasa la autenticación.

Cambios:
1. `ratelimit.ts`: middleware de Hono con cubo de fichas en memoria por IP. Límites por defecto: 120 peticiones/min para `GET`/proxy y 20/min para `POST`; configurables con `LIQUIVEST_RATE_LIMIT_GET_PER_MIN` y `LIQUIVEST_RATE_LIMIT_POST_PER_MIN`. Respuesta 429 con `Retry-After`. Limpiar entradas inactivas cada minuto.
2. La IP sale del socket; solo se lee `x-forwarded-for` (primer valor) si `LIQUIVEST_TRUST_PROXY=1`.
3. Aplicarlo a `/api/*` excepto `/health`.
4. Caché con TTL de 10 s y una sola petición en vuelo (`single-flight`) para `fetchStreams` por red, y de 15 s para `fetchSettings`. Los errores no se cachean.
5. Añadir las variables nuevas a `.env.example` y `server/README.md`.

Tests: 121.ª petición en un minuto responde 429; IPs distintas no se afectan; dos llamadas simultáneas a `/api/streams` hacen una sola consulta upstream; un error no queda cacheado.

---

## VF-19 (P1) Topes y validaciones del sandbox demo

Archivos: `server/src/routes/demo.ts`, `server/src/demo.ts`, `server/src/config.ts` (+ tests).

Problemas:
- El tope diario es por dirección: con direcciones nuevas se evita fácilmente.
- `stream` bloquea 10 ADA de la wallet demo por llamada y no tiene ningún tope.
- `settle` ignora `beneficiaryAddress` (`void beneficiaryAddress`) y no comprueba que el stream pertenezca al demo ni a quien lo pide.

Cambios:
1. Variable nueva `LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE` (por defecto 500 000 000) y contador `daily:<fecha>:global` en `demo_state`.
2. `fund` suma 25 ADA y `stream` suma 12 ADA (10 ADA más comisiones) al contador por dirección y al global; al superar cualquiera, 429.
3. En `settle`, tras decodificar el datum: comprobar que el script del stream coincide con el de la config, que `locker` es la credencial de la wallet demo y que `beneficiary` es la credencial de pago de `beneficiaryAddress`; si no, lanzar error (se devuelve 400).
4. Eliminar `void beneficiaryAddress`.

Tests: superar el tope global con direcciones distintas; `stream` cuenta en el tope; `settle` sobre un stream ajeno es rechazado.

---

## VF-20 (P2) Endurecer el flujo de settlements

Archivo: `server/src/routes/settlements.ts` (+ tests).

Cambios:
1. En `offer`, `complete` y `cancel`, exigir que el body incluya `settlementId` igual al `:id` de la ruta. Así la firma queda atada al settlement concreto. 400 si falta o no coincide. Actualizar `server/README.md`.
2. En `complete`, si llega `txCbor`, comprobar que su id de transacción (`cst.Transaction.fromCbor(cst.TxCBOR(hex)).getId()`) es igual al de la oferta guardada; si no, 400. Solo cambian los testigos.
3. En `offer`, si `settings.paused` es verdadero, responder 409 `"Protocol is paused"` antes de verificar.
4. Documentar en el README del servidor dos límites: solo se aceptan partes con credencial de clave (un locker multisig o `script` no puede usar este flujo), y `settleAmount` debe ser <= 2^53 - 1.

Tests: ids que no coinciden, `txCbor` con otro id, protocolo en pausa.

---

## VF-21 (P2) CORS y despliegue

Archivos: `server/src/index.ts`, `server/README.md`, nuevo `server/deploy/liquivest-server.service`.

Cambios:
1. CORS explícito con `LIQUIVEST_ALLOWED_ORIGINS` (lista separada por comas). Vacío significa mismo origen (sin cabeceras CORS). Nunca `*`.
2. Cabeceras de seguridad básicas (`x-content-type-options: nosniff`, `cache-control: no-store` en `/api/settlements` y `/api/demo`).
3. README: sección de despliegue detrás de Caddy o nginx con TLS, unidad `systemd` con `Restart=on-failure`, usuario sin privilegios, `Environment=NODE_OPTIONS=--disable-warning=ExperimentalWarning`, y copia periódica de `data/liquivest.sqlite` (usar `sqlite3 .backup`, no copiar los archivos `-wal` a mano).

---

## Pendientes humanos

- Commitear VF-14 y VF-15 (cuatro archivos listados arriba).
- VF-13: levantar Yaci, ejecutar los tres tests de integración y guardar la salida en `docs/lv12-evidence.txt`.
- Ejecutar `cd server && npx tsc --noEmit && npx vitest run` y pegar el resultado (en esta ronda no se pudo).
- LV-17/LV-18 frontend: implementación parcial en árbol (ver fila de tabla); falta revisión funcional/manual E2E en Preprod (2 wallets) y soporte multisig completo de co-firma.

## Nota de esta sesión (frontend)

- Cambios solo en `frontend/` (+ este doc). No se tocó `on-chain/` ni el ABI.
- `frontend/src/settlements.ts`: cliente de handoff de settlements (CIP-8 canónico via `buildSignedRequest`, firma CIP-30 `signData`, acciones request/offer/complete/cancel/get).
- `frontend/src/components/StreamsTab.tsx`: drawer MutualEarlySettle pasa a flujo 2-pasos (locker solicita -> contraparte construye+firma parcial+oferta verificada por servidor -> locker verifica localmente y co-firma+envía; binding de tx id en complete lo aplica el servidor). Verificación local usa `verifySettlementTx` (defensa en profundidad) con `feeCollectorAddress` de settings.
- `frontend/src/components/FactoringMarketTab.tsx`: orderbook acepta listados con ask en token (muestra etiqueta token); APR/descuento solo para asks en ADA.
- `frontend/src/App.tsx`: pasa `wallet/provider/apiBase/feeCollectorAddress/onStatus` a `StreamsTab`.
- Alineación API: `CreateStreamTab` usa `asset` singular; `SmartWalletTab` usa API actual de `SmartWalletTreasury`; `utils/Factoring` usan `buyout`.
- Verificación: `cd frontend && npx tsc --noEmit` ✅. `server` vitest 84/84 ✅ (previo en sesión). `off-chain` 64 passed/3 skipped ✅ (previo en sesión).

## Veredicto

El backend puede seguir hacia LV-18, pero VF-16 y VF-17 deben cerrarse antes: el primero permite falsear la comisión del protocolo en la verificación del servidor, y el segundo deja abrir settlements sobre streams falsos. VF-18 y VF-19 deben estar antes de exponer el servidor en un VPS público.
