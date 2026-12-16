# Verificación de LV-01 a LV-12 y tickets de corrección (prefijo `VF-`)

Fecha: 2026-12-16. Verificador: Claude (revisión de código + ejecución local).
Los tickets usan el prefijo `VF-` para no chocar con `LV-xx` de `TICKETS_PLAN.md` y `mainnet-tickets.md`.

## 1. Resultado de las verificaciones ejecutadas

| Comprobación | Resultado |
|---|---|
| `aiken fmt --check` (on-chain) | OK |
| `aiken check` | 96 tests, 0 errores, 0 warnings (12 son fuzz `p*`) |
| `aiken check --max-success 1000` | 12 084 checks, 0 errores (90 s) |
| `aiken build` en copia temporal | hash `03626afc569c2d3476ac4c49f941a89eefaff85e1c5e862d664ccb66`, 8 846 bytes; coincide con `blueprint/plutus.json` y `on-chain/plutus.json` |
| `npx tsc --noEmit` (off-chain) | OK |
| `npx vitest run` (off-chain) | 43 pasan, 3 skipped (los 3 `*.integration.test.ts`, requieren Yaci) |
| Tests de integración y de ataque contra nodo real (LV-12) | NO ejecutados: `INDEXER_URL` vacío y `docker ps` no muestra contenedores |
| Lectura del validador y reglas contra los criterios de LV-02 a LV-05 | Conforme: 10 redeemers, `fee_collector: Address`, anti-sniping `ub <= min(deadline,end_time)`, un solo input de script en Buyout y MutualEarlySettle |

Conclusión: LV-01 a LV-11 están implementados y sus tests locales pasan. LV-12 solo está cumplido a medias (los tests existen pero no se han ejecutado contra un nodo). Los tickets VF-01 a VF-05 deben cerrarse antes de delegar LV-13 a LV-16.

## 2. Orden de ejecución

1. Antes de LV-13..16: VF-01, VF-02, VF-03, VF-04, VF-05.
2. En paralelo o después, antes de LV-20/21/22: VF-06, VF-07, VF-09, VF-10.
3. VF-08 es una decisión de diseño; la toma un modelo fuerte o una persona, no el ejecutor.

Regla común para todos los tickets: no cambiar el ABI on-chain (`types.ak`, `liquivest.ak`) salvo que el ticket lo diga; ejecutar los comandos de verificación del ticket y pegar la salida en el PR.

---

## VF-01 (P0) Congelar el trabajo en git

Problema: `git status` muestra 34 entradas sin commitear (todo M1 y M2: `on-chain/lib/liquivest/`, `signed-request.ts`, `strict-provider.ts`, `verify-settlement.ts`, `treasury.ts`, `docs/`, `spec/treasury.md`, tests). El último commit (`2274ecb`) es anterior a todo esto. Además git avisa de conversión LF->CRLF.

Cambios:
1. Crear `.gitattributes` en la raíz con `* text=auto eol=lf` y `*.pdf binary`, `*.png binary`, `*.psd binary`.
2. Crear una rama `mainnet-prep` y commitear en 4 commits: (a) `on-chain/` + `spec/`, (b) `off-chain/`, (c) `docs/`, (d) resto. Mensajes en inglés, estilo `feat:`/`docs:`.
3. No tocar `.env*` ni `plutus.json` (están en `.gitignore`).

Aceptación: `git status --porcelain` vacío; `git log --oneline -5` muestra los 4 commits; `cd on-chain && aiken check` y `cd off-chain && npx vitest run` siguen en verde.

No hacer: reescribir historia de commits previos, force-push.

---

## VF-02 (P0) `strictUtxoReads` no es seguro con llamadas concurrentes

Archivo: `off-chain/src/strict-provider.ts` (+ `strict-provider.test.ts`).

Problema: `lastFatalAxiosError` es una variable única por provider. Con dos llamadas simultáneas (el backend LV-13/14 compartirá un provider), el interceptor de la llamada B puede escribir el error y la llamada A lo recoge (A falla sin motivo), o el `takeFatal()` de A lo borra antes de que B lo lea y B devuelve `[]` en silencio. Eso reintroduce exactamente el bug que LV-10 quería eliminar.

Cambio requerido: serializar las llamadas guardadas por instancia con una cola de promesas (sin `AsyncLocalStorage`, porque este módulo también se importa desde el navegador):

1. Dentro de `strictUtxoReads`, declarar `let queue: Promise<unknown> = Promise.resolve();`.
2. En el `Proxy`, para métodos de `GUARDED_METHODS`, envolver el cuerpo actual en `const run = () => { ...cuerpo actual... }; const p = queue.then(run, run); queue = p.catch(() => undefined); return p;`.
3. El timeout (`withTimeout`) sigue dentro de `run`, así que una llamada colgada libera la cola al vencer.
4. Documentar en el JSDoc: "las lecturas de un mismo provider se ejecutan en serie; para paralelismo crear varias instancias".

Tests nuevos en `strict-provider.test.ts`:
- Dos llamadas lanzadas con `Promise.all`: una a un mock que responde HTTP 500 y que Mesh "traga" devolviendo `[]`, otra que responde OK. Esperado: la primera rechaza con `ProviderError` (status 500), la segunda devuelve su valor.
- 50 llamadas alternadas OK/500: exactamente 25 rechazan y 25 resuelven, cada una con su resultado.
- Una llamada que excede `timeoutMs` no bloquea las siguientes.

Aceptación: `npx vitest run src/strict-provider.test.ts` en verde con los tests nuevos; `npx tsc --noEmit` limpio.

No hacer: quitar el wrapper de timeout; usar `node:async_hooks`.

---

## VF-03 (P1) `mutualEarlySettle` del SDK no emite salida de ahorro para el locker

Archivo: `off-chain/src/contract.ts`, método `mutualEarlySettle` (+ `contract.test.ts`).

Problema: el método solo construye los pagos al vendedor y al colector. El ahorro (`lockedQty - settleAmount`) cae en el change de quien arma la transacción. Si la arma el beneficiario, el ahorro se queda con él; `verifySettlementTx` lo rechazaría, pero el SDK no permite construirla correctamente desde ese lado, y el hand-off de LV-16 la va a necesitar.

Cambio:
1. Añadir al parámetro de entrada `lockerAddress: string` (obligatorio, dirección bech32 completa donde el locker recibe el ahorro).
2. Calcular `savings = lockedQty - settleAmount` (misma unidad del activo del stream). Si `savings > 0`, añadir un `output` a `lockerAddress` con ese valor. Para activos no-ADA incluir la compañía de ADA mínima usando la misma constante/función que usan los otros pagos (`MIN_FEE_UTXO_LOVELACE` / `makePaymentValue`); para ADA, el valor es `savings` en lovelace (si es menor que el mínimo del ledger, subir al mínimo y que el pagador cubra la diferencia).
3. Sin datum en esta salida.
4. Actualizar `cli.ts` y cualquier llamador (buscar con `grep -rn mutualEarlySettle off-chain frontend/src`) para pasar `lockerAddress`.

Tests (en `contract.test.ts`, sin red, usando el builder offline que ya usan los tests existentes): construir la transacción para un stream ADA y uno tUSDM con `lockerAddress` distinto del pagador y comprobar por CBOR que existe una salida a `lockerAddress` con el ahorro exacto.

Aceptación: `npx vitest run src/contract.test.ts` y `npx tsc --noEmit` en verde; `contract.integration.test.ts` actualizado compila (la ejecución real va en VF-05).

No hacer: cambiar el redeemer ni el validador.

---

## VF-04 (P1) Endurecer `verifySettlementTx`

Archivo: `off-chain/src/verify-settlement.ts` (+ `verify-settlement.test.ts`).

Problemas:
- (a) Cuando el co-firmante es el locker, el ahorro se valida solo por la credencial de pago: quien arma la transacción puede pagar a la clave del locker con una stake key propia. Hoy ese caso pasa la verificación.
- (b) No se fija el redeemer: la transacción podría gastar el stream con otro redeemer firmado por el co-firmante.
- (c) No se rechaza una salida de continuación hacia el script del stream.

Cambios:
1. Añadir a los parámetros `lockerAddress: string` (bech32 completo). Cuando `cosignerRole === "locker"`, el ahorro debe estar en salidas cuya dirección sea exactamente igual a `lockerAddress` (comparar dirección completa, no credencial). Cuando el co-firmante es el beneficiario, mantener la regla actual y exigir además que el ahorro no vaya a ninguna dirección distinta de `lockerAddress`.
2. Decodificar los redeemers de la transacción (con `cst`, como ya hace el archivo para el resto) y exigir que el redeemer del input del stream sea `Constr 9 [settleAmount]` con `settleAmount` igual al acordado. Error: `SettlementVerificationError` con la palabra "redeemer" en el mensaje.
3. Rechazar cualquier salida cuya credencial de pago sea el script hash del stream.

Tests nuevos (mismo helper `buildRawTxCbor`; ampliarlo para aceptar redeemers):
- Mutation 11: ahorro pagado a la clave de pago del locker con stake key del atacante, co-firmante locker, se rechaza.
- Mutation 12: redeemer distinto de `Constr 9`, se rechaza.
- Mutation 13: `settleAmount` del redeemer distinto del acordado, se rechaza.
- Mutation 14: salida de continuación al script, se rechaza.
- Aceptación honesta con `cosignerRole: "locker"` y `lockerAddress` correcto.
- Las 10 mutaciones y 2 aceptaciones actuales deben seguir pasando (actualizar sus llamadas con `lockerAddress`).

Aceptación: `npx vitest run src/verify-settlement.test.ts` con al menos 18 tests en verde.

No hacer: relajar ninguna comprobación existente.

---

## VF-05 (P1) Cerrar LV-12: controles honestos y ejecución real

Archivo: `off-chain/src/attack.integration.test.ts`.

Problemas:
- Solo hay control honesto para el ataque 3 (Revoke). Los ataques 1 (MutualEarlySettle sin fee) y 2 (Buyout tras `end_time`) podrían estar fallando por otra causa y el test pasaría igual, porque la regex `/PlutusFailure|ValidationTagMismatch|FailedUnexpectedly|Script/i` es demasiado amplia (`Script` coincide con errores de fase 1).
- Los tests de integración no se han ejecutado en esta verificación.

Cambios:
1. Antes del ataque 1, enviar una transacción honesta equivalente (mismo tipo de stream tUSDM, `settleAmount` 4 000, con salida al colector y al locker) con el mismo `withBudget` y sin evaluador; debe aceptarse. Usar un segundo stream para no consumir el del ataque.
2. Antes del ataque 2, enviar un `BuyoutStream` honesto sobre otro stream listado, con `until` antes de `end_time`; debe aceptarse.
3. Cambiar la regex a `/PlutusFailure|ValidationTagMismatch|FailedUnexpectedly|ScriptFailures|Plutus script failed/i` y registrar el texto del error en el log del test.
4. En el ataque 2, comprobar además que el texto no contiene `OutsideValidityInterval` ni `BadInputs`.

Ejecución (la hace una persona con Docker, no el modelo ejecutor): `just devnet-up`, esperar a Yaci, `cd off-chain && npx vitest run src/contract.integration.test.ts src/treasury.integration.test.ts src/attack.integration.test.ts`. Adjuntar la salida al PR.

Aceptación: los 3 archivos de integración pasan contra Yaci; los dos controles nuevos se aceptan y los 3 ataques se rechazan.

---

## VF-06 (P1) Guardas de Mainnet en el SDK

Archivos: `off-chain/src/settings.ts` (`launchSettings`), `off-chain/src/treasury.ts` (`launchWalletConfigSettings`).

Problemas:
- `launchSettings` exige `applyDelay >= 24 h` en mainnet pero deja que `authCredential` sea la clave única del pagador y que `feeCollector` sea la dirección del pagador por defecto.
- `launchWalletConfigSettings` usa una sola clave como autoridad y `applyDelay ?? 0`, sin guardas.

Cambios:
1. En mainnet (`networkId === 1` o `network === "mainnet"`), `launchSettings` debe lanzar error si `authCredential` no es de tipo `script` (multisig nativo) o si `feeCollector` no se pasó explícitamente.
2. `launchWalletConfigSettings` debe aceptar `authCredential` y `applyDelay` como parámetros y aplicar las mismas guardas en mainnet (`applyDelay >= MAINNET_MIN_APPLY_DELAY_MS`, credencial `script`).
3. Mantener el comportamiento actual en preprod/preview/devnet.

Tests: en `settings.test.ts` y `treasury.test.ts`, casos que rechazan mainnet con clave única, con `feeCollector` omitido y con delay 0; y casos que aceptan multisig + 24 h.

Aceptación: `npx vitest run` en verde con los casos nuevos.

---

## VF-07 (P2) Reference script en lugar seguro

Archivo: `off-chain/src/contract.ts` (`deployReferenceScript`, `resolveReferenceScriptUtxo`).

Problema: el reference script se envía a la dirección del deployer (45 ADA fijos). Si esa wallet gasta ese UTxO, `resolveReferenceScriptUtxo` lanza error y no hay respaldo.

Cambios:
1. Añadir parámetro `recipientAddress` a `deployReferenceScript`; en mainnet es obligatorio y no puede ser igual a la dirección del pagador (error claro).
2. Documentar en el JSDoc que debe ser una dirección multisig nativa o un script que nunca valide, nunca la wallet operativa.
3. En `resolveReferenceScriptUtxo`, si el UTxO configurado no existe, hacer fallback al script inline y emitir un `console.warn` una sola vez.

Tests: en `contract.test.ts`, mainnet sin `recipientAddress` lanza; con UTxO inexistente hace fallback.

---

## VF-08 (DECISIÓN, modelo fuerte o persona) `Settings` mal formado deja `Revoke` inutilizable

Confirmado leyendo `contracts_library/settings/typed.ak`: `settings_typed` solo exige `Constr(0, [_])`; el campo interno puede ser cualquier `Data`. `protocol_settings.read` usa `expect`, así que una propuesta bien formada pero con valores fuera de rango (`buyout_fee_bps > 500`, `max_validity_ms < 60 000`, colector inválido) pasa el validador de Settings y deja sin funcionar `Revoke`, `ListForBuyout`, `BuyoutStream` y `MutualEarlySettle` hasta corregirla. `Claim` y `Cancel` no se ven afectados.

Opciones a decidir: (1) aceptarlo y documentarlo en `spec/liquivest.md` (mitigación: multisig + timelock 24 h + verificación del script de Settings en `deployments/mainnet.json`); (2) hacer que `Revoke` use un `max_validity_ms` por defecto cuando Settings no es legible (cambia el ABI/hash); (3) usar una variante de Settings con validador propio que valide el contenido (cambia el despliegue).

Mientras no haya decisión, el ejecutor no toca el validador. Entregable de este ticket: una nota en `spec/liquivest.md` con la decisión y el razonamiento.

---

## VF-09 (P2) Documentación desfasada respecto al código

Archivos: `README.md`, `liquivest/README.md`, `off-chain/src/settings.ts` (`PREPROD_DEFAULT_DEPLOYMENT`).

Problema: el README sigue describiendo el esquema anterior: 12 redeemers (incluye `TopUp` y `AcceptOffer`), `fee_collector` como `ByteArray`, 81 checks, hash `e41905a2…`. El código actual tiene 10 redeemers, `fee_collector: Address`, 96 tests (12 fuzz) y hash `03626afc569c2d3476ac4c49f941a89eefaff85e1c5e862d664ccb66` (8 846 bytes). El Settings desplegado en Preprod usa el datum viejo y el validador nuevo no puede leerlo.

Cambios:
1. Actualizar números y lista de redeemers en ambos README y en la tabla de "Strict On-Chain Security".
2. Añadir una nota visible: "El despliegue público de Preprod corresponde al esquema anterior; se actualizará con LV-21".
3. Marcar `PREPROD_DEFAULT_DEPLOYMENT` con un comentario `// STALE: old schema, replaced by deployments/preprod.json in LV-21`.
4. No tocar landing, deck ni dApp hospedado (se hace tras la redeploy).

Aceptación: `grep -rn "e41905a2\|12 Redeemers\|81 Aiken" README.md liquivest/README.md` no devuelve resultados.

---

## VF-10 (P2) `just build` falla en Linux y macOS

Archivo: `Justfile` (raíz), receta `build-frontend`.

Problema: usa sintaxis PowerShell (`Push-Location`, `Test-Path`) sin `[windows]`, y el README promete que funciona en todas las plataformas. El CI actual no lo detecta porque llama a `npm` directamente.

Cambio: dividir la receta con atributos `[windows]` (versión PowerShell actual) y `[unix]` (equivalente con `cd frontend && npm ci --silent && npm run build`), como ya hace la receta `frontend`.

Aceptación: en Linux (o WSL) `just build` termina sin error; en Windows sigue funcionando. Opcional, junto con LV-20: añadir al CI `aiken fmt --check` y `aiken check`.

---

## Anexo: lo que NO se pudo verificar

- Ejecución real de LV-12 contra Yaci (ver VF-05).
- Contenido de `contract.integration.test.ts` y `treasury.integration.test.ts`.
- `cli.ts` (comando `deploy-ref-script`) y los 7 tests de `strict-provider.test.ts` más allá de que pasan.
- Que `strictUtxoReads` se comporte igual sobre Koios/Blockfrost reales que con los mocks: solo se comprobó que `@meshsdk/provider` expone `_axiosInstance`, que es lo que el módulo necesita.


---

# Segunda ronda (2026-12-16): revisión de VF-01..VF-10 y preparación de LV-13..LV-16

## 3. Resultado de la revisión

| Ticket | Estado | Evidencia |
|---|---|---|
| VF-01 | OK | Rama `mainnet-prep`, 5 commits nuevos, `git status` vacío, `.gitattributes` presente |
| VF-02 | OK | Cola de promesas por instancia en `strictUtxoReads`, 10 tests (incl. 50 llamadas alternadas OK/500) |
| VF-03 | OK | `lockerAddress` obligatorio, salida de ahorro ADA y token, tests en `contract.test.ts` |
| VF-04 | Parcial | Funciona, pero tiene un hueco nuevo (VF-11) y un endurecimiento pendiente (VF-12) |
| VF-05 | No verificado | Controles honestos y regex nueva presentes en el código; los tests de integración siguen `skipped` aquí. No se ejecutaron en esta revisión (no hay Yaci activo y `devnet` reescribe `.env`) |
| VF-06 | OK | Guardas de mainnet en `launchSettings` y `launchWalletConfigSettings`, con tests |
| VF-07 | OK | `recipientAddress` obligatorio y distinto del pagador en mainnet; fallback con `console.warn` |
| VF-08 | Pendiente (decisión) | Sin nota en `spec/liquivest.md` |
| VF-09 | OK | README con 10 redeemers, 96 tests, 59 tests off-chain, hash `03626afc…` y nota pre-redeploy |
| VF-10 | OK | `build-frontend` con variantes `[windows]` y `[unix]` (no probado en Linux) |

Reejecutado: `aiken fmt --check` limpio, `aiken check` con 96 tests en verde, `tsc` limpio, `vitest` con 59 pasados y 3 omitidos. El validador no cambió desde el commit `d014246`.

---

## VF-11 (P0) `verifySettlementTx` no ata `lockerAddress` al locker del datum

Archivo: `off-chain/src/verify-settlement.ts` (+ `verify-settlement.test.ts`).

Problema: `lockerAddress` solo se usa para filtrar salidas; nunca se comprueba que su credencial de pago sea `datum.schedule.locker`. Si quien arma la transacción (o la API del servidor) aporta un `lockerAddress` propio, el ahorro puede pagarse a esa dirección y la verificación pasa, aunque el locker no reciba nada.

Cambios:
1. Tras decodificar el datum, calcular `addressCreds(params.lockerAddress)` y exigir `matchesCred(creds, datum.schedule.locker)`. Si no coincide, lanzar `SettlementVerificationError("lockerAddress does not belong to the stream locker")`.
2. Si `params.lockerAddress` no es un bech32 válido, lanzar el mismo tipo de error.
3. Documentar en el JSDoc del parámetro que el cliente del co-firmante debe pasar su propia dirección, y que el servidor debe validarla contra el datum on-chain (nunca confiar en el cuerpo de la petición).

Tests nuevos:
- `lockerAddress` de una clave distinta a la del locker, con el ahorro pagado a esa dirección: se rechaza (hoy pasaría).
- `lockerAddress` con la clave del locker y una stake key distinta: se acepta si el ahorro va exactamente a esa dirección.
- `lockerAddress` malformado: se rechaza.

Aceptación: `npx vitest run src/verify-settlement.test.ts` en verde con al menos 21 tests; `npx tsc --noEmit` limpio.

Estado (2026-12-16): cerrado. `lockerAddress` se valida contra `datum.schedule.locker`; dirección malformada rechazada; JSDoc actualizado; 3 tests nuevos.

---

## VF-12 (P1) Fijar el propósito del redeemer en `verifySettlementTx`

Archivo: `off-chain/src/verify-settlement.ts`.

Problema: el redeemer se busca por `index` y constructor `9`, sin comprobar que sea de tipo spend. Con `allowAuthorizedScriptWithdrawals` activo, un redeemer de `withdraw` con el mismo índice y `Constr 9` puede hacerse pasar por el del stream.

Cambios:
1. Filtrar los redeemers por propósito spend (en el core del SDK es el campo `purpose`; comprobar su valor real en un test y no suponerlo).
2. Calcular `streamInputIndex` sobre los inputs ordenados lexicográficamente por `(txId, index)`, que es el orden que usa el ledger para el índice del redeemer.
3. Exigir exactamente un redeemer de spend para ese índice.

Tests nuevos: tx con withdraw-0 permitido cuyo redeemer es `Constr 9` en el mismo índice y el stream gastado con otro redeemer: se rechaza. Tx honesta con inputs en orden distinto al lexicográfico: se acepta.

Estado (2026-12-16): cerrado. Se filtra `purpose === "spend"`, el índice se calcula sobre inputs ordenados por `(txId, index)`, y se exige exactamente un redeemer de spend para ese índice; 2 tests nuevos. Archivo en verde con 23 tests y `tsc` limpio.

---

## VF-13 (P2) Ejecutar y adjuntar evidencia de LV-12

Lo hace una persona. Respaldar `.env`, ejecutar `just docker-up` (el script `devnet/scripts/set-env.mjs` escribe las URLs de Yaci en `../.env`), correr `cd off-chain && npx vitest run src/contract.integration.test.ts src/treasury.integration.test.ts src/attack.integration.test.ts`, guardar la salida en `docs/lv12-evidence.txt`, `just -f devnet/Justfile clean` y restaurar `.env`.

---

# Addendum para los ejecutores de LV-13..LV-16

Rama de partida: `mainnet-prep`. Estas notas complementan los criterios de `mainnet-tickets.md`; en caso de conflicto, mandan estas.

## Para todos (M3)

- Importar del SDK (`off-chain/src/index.ts`): `buildSignedRequest`, `parseSignedRequestMessage`, `verifySignedRequestPayload`, `canonicalJson`, `strictUtxoReads`, `ProviderError`, `verifySettlementTx`, `SettlementVerificationError`. No reimplementar ninguna.
- `strictUtxoReads` serializa las llamadas por instancia. En el servidor, crear una instancia por red y no compartirla entre cadenas; para el indexador usar `fetch` directo con comprobación explícita de `response.ok`.
- Ninguna API key, mnemónico ni `.env` se registra en logs ni se devuelve en respuestas.

## LV-13

- `node:sqlite`: `import { DatabaseSync } from "node:sqlite"`; API síncrona (`db.exec`, `db.prepare(sql).run/get/all`). Requiere Node >= 22.13 sin flags; en Node 24 imprime `ExperimentalWarning` (arrancar con `--disable-warning=ExperimentalWarning` o documentarlo).
- `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`.
- `used_nonces(network TEXT, signer TEXT, nonce TEXT, expires_at INTEGER, PRIMARY KEY(network, signer, nonce))`. Consumir el nonce con un `INSERT` que falle por clave duplicada, nunca con `SELECT` y luego `INSERT`.
- `config.ts` valida al arrancar y aborta si falta una variable obligatoria; el perfil `mainnet` nunca lee `LIQUIVEST_DEMO_MNEMONIC`.

## LV-14

- La whitelist del proxy lista rutas exactas (método + patrón), no prefijos. Rechazar con 404 todo lo demás, y con 413 cualquier body > 512 KB.
- El indexador devuelve 502/503 si cualquier página upstream falla; nunca devuelve resultados parciales como 200.
- Límite máximo de páginas por consulta para evitar bucles infinitos.

## LV-15

- Formato del mensaje firmado: el que ya define `signed-request.ts` (acción, red, timestamp, nonce, hash del body canónico). Validar además en el servidor: acción dentro de una lista permitida, red igual a la de la ruta, nonce hexadecimal de 16 a 64 caracteres, timestamp dentro de 5 minutos.
- El firmante se resuelve desde el datum on-chain del stream (`schedule.locker` o `schedule.beneficiary`), nunca desde el body. 401 si la firma es inválida, expirada o el nonce ya se usó; 403 si firma una wallet que no es parte del stream.
- Llamada a `verifySettlementTx`:
  - `streamUtxo`: resuelto en cadena por outRef.
  - `feeCollectorAddress` y `buyoutFeeBps`: leídos del Settings on-chain, nunca del body.
  - `networkId`: de la configuración de la ruta.
  - `lockerAddress`: del body, pero el servidor debe comprobar antes que su credencial de pago coincide con `schedule.locker` (tras VF-11 lo hace también el verificador).
  - `cosignerRole`: la contraparte de quien propone.
- La verificación del servidor es defensa en profundidad. Dejar escrito en el código y en el README del servidor que el cliente del co-firmante debe volver a ejecutar `verifySettlementTx` localmente antes de firmar (se implementa en LV-18).
- Límites: tamaño máximo del CBOR (64 KB), número de settlements abiertos por wallet y por stream, y 429 al excederlos.

## LV-16

- La contraparte demo debe llamar a `verifySettlementTx` con sus propios datos antes de firmar cualquier transacción.
- El lock de concurrencia y la reserva de UTxOs en vuelo se guardan en SQLite, no en memoria, para sobrevivir a reinicios.
- `server.test.ts` usa providers simulados (sin Yaci). Incluir: replay de nonce, firma de wallet ajena, CBOR con `lockerAddress` ajeno (caso VF-11), CBOR con redeemer distinto (VF-12), proxy fuera de whitelist, demo en mainnet con 404 y tope diario.

## Orden recomendado

1. Cerrar VF-11 y VF-12 y mergear a `mainnet-prep`.
2. Ejecutar LV-13, luego LV-14 y LV-15 en paralelo, y LV-16 al final.
3. VF-08 (decisión de Settings) y VF-13 (evidencia de LV-12) pueden ir en paralelo, pero deben estar cerrados antes de LV-20.
