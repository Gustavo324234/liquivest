# VF-26 resuelto: opción 3 (garantía on-chain + datos independientes) y tickets VF-29 a VF-32

Fecha: 2026-12-16. Rama: `mainnet-prep`.

## 1. Qué cambió en el validador (ya hecho por el verificador, sin commitear)

Archivos modificados en `on-chain/`: `lib/liquivest/rules.ak`, `validators/liquivest.ak`, `validators/market_settle.test.ak`, `validators/properties.test.ak`. No hay cambios en `types.ak`: el ABI de datum y redeemer no cambia.

### Regla nueva en `MutualEarlySettle`

Con `savings = locked_qty - settle_amount`, si `savings > 0` el locker debe recibir al menos `savings` unidades del activo del stream en salidas que cumplan las tres condiciones:
1. credencial de pago igual a `datum.schedule.locker`;
2. datum inline igual al `OutputReference` del stream (la misma marca que llevan los pagos al beneficiario y al colector);
3. sin reference script.

Si la credencial de pago del `fee_collector` es la del locker, la comisión no cuenta como ahorro: se resta `fee` de lo recibido antes de comparar con `savings`. Si `savings == 0` no se exige ninguna salida.

Funciones nuevas en `rules.ak`: `paid_to_credential` y `expect_locker_savings`. La llamada está al final de la rama `MutualEarlySettle`, tras `expect_fee_split_payouts`.

### Efecto sobre el script

| | Antes | Ahora |
|---|---|---|
| Hash `stream.spend` | `03626afc569c2d3476ac4c49f941a89eefaff85e1c5e862d664ccb66` | `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` |
| Tamaño | 8 846 bytes | 9 096 bytes |
| Tests Aiken | 96 | 107 (11 nuevos: C29-C31, R38-R44, P11) |
| `aiken check --max-success 1000` | 12 084 checks | 13 094 checks, 0 errores |

`aiken fmt --check` limpio y `aiken build` correcto.

### Límites que quedan (documentar, no resolver)
- La cadena fija la credencial de pago, no la clave de stake del locker (el datum no la guarda). La comprobación de la dirección completa sigue en el cliente (`verifySettlementTx`).
- Un locker que sea un script Plutus tiene que poder gastar una salida con datum inline igual al `OutputReference`. Con locker de clave o script nativo (el caso de `SmartWalletTreasury`) no hay problema.
- Cualquier transacción de liquidación construida con el SDK anterior deja de ser válida: hay que reconstruir con el SDK nuevo.

## 2. Tickets para el ejecutor

Reglas comunes:
- No modificar nada en `on-chain/` (ya está hecho y verificado). Si crees que hace falta, detente y avisa.
- No tocar `server/` salvo lo que diga el ticket.
- Un commit por ticket, mensajes en inglés (`feat(off-chain): ...`).
- Al terminar cada ticket: `npx tsc --noEmit` y `npx vitest run` en cada paquete tocado, en verde. Pega la salida.
- Orden: Paso 0, VF-29, VF-30, VF-31, VF-32.

### Paso 0: commitear el cambio on-chain

Revisar `git diff -- on-chain` y commitear solo esos cuatro archivos con el mensaje `feat(on-chain): enforce locker savings in MutualEarlySettle (VF-26)`. Antes: `cd on-chain && aiken fmt --check && aiken check` debe dar 107 tests en verde. Dejar `docs/tickets-VF28.md` y este archivo sin commitear hasta el final (van en el commit de VF-32).

---

## VF-29 (P0) SDK: construir y verificar la salida de ahorro del locker

Archivos: `off-chain/src/contract.ts` (`mutualEarlySettle`), `off-chain/src/verify-settlement.ts`, `off-chain/src/contract.test.ts`, `off-chain/src/verify-settlement.test.ts`.

### A. `mutualEarlySettle` (contract.ts)
La salida de ahorro que añadió VF-03 va ahora sin datum. Cambios:
1. Cuando `savings = lockedQty - settleAmount > 0`, la salida a `lockerAddress` debe llevar un datum inline igual al `OutputReference` del stream (txHash y outputIndex del `streamUtxo`). Usar el mismo helper o la misma codificación con la que ya se marcan las salidas al beneficiario y al colector en este método; no inventar una nueva.
2. Si `savings == 0`, no añadir salida de locker.
3. Para streams de token, mantener la compañía de ADA mínima que ya se calcula.
4. No cambiar la firma pública del método.

### B. `verifySettlementTx` (verify-settlement.ts)
Reflejar en el cliente la regla on-chain, sin quitar ninguna comprobación existente:
1. Una salida cuenta como ahorro del locker solo si su dirección es exactamente `lockerAddress`, su datum inline es el `OutputReference` del stream y no lleva reference script.
2. Si la credencial de pago de `feeCollectorAddress` es la del locker, restar la comisión de lo recibido antes de comparar con `lockerSavings`.
3. Con `lockerSavings == 0` no se exige ninguna salida.
4. Mantener el rechazo de salidas con la credencial del locker pero otra dirección (secuestro de stake).
5. Mensajes de error que contengan `locker savings`.

### C. Tests
En `verify-settlement.test.ts` (ampliar `buildRawTxCbor` para aceptar `datum` inline en las salidas si aún no lo hace) añadir, además de actualizar las aceptaciones existentes con la salida marcada:
- ahorro sin marca: rechazado;
- ahorro marcado con otro `OutputReference`: rechazado;
- ahorro con reference script: rechazado;
- ahorro repartido en dos salidas marcadas a `lockerAddress`: aceptado;
- locker igual al colector con solo la salida de comisión: rechazado;
- locker igual al colector con salida única de comisión + ahorro: aceptado;
- ahorro cero sin salida de locker: aceptado.
En `contract.test.ts`: la salida de ahorro lleva el datum con el `OutputReference` y no aparece cuando el ahorro es cero.

### Aceptación
`cd off-chain && npx tsc --noEmit && npx vitest run` en verde; después `cd ../server && npx tsc --noEmit && npx vitest run` y `cd ../frontend && npx tsc --noEmit && npx vitest run` también en verde. Si algún test de `server/` o `frontend/` construía transacciones de liquidación con el formato anterior, actualizar su fixture (solo test-support y tests, no lógica).

---

## VF-30 (P0) Frontend: comprobar el UTxO del stream por una ruta independiente del backend

Archivos: nuevo `frontend/src/independent-chain.ts` y su test, `frontend/src/components/StreamsTab.tsx` (`doCoSignAndComplete`), `frontend/.env.example` o el README del frontend.

### Problema
En el paso de co-firma del locker, `streamUtxo` viene de la lista que sirve el backend. Con el ahorro ya garantizado on-chain, un backend malicioso ya no puede hacer que el locker cobre menos. Aun así el cliente debe comprobar que los datos del stream coinciden con la cadena, para no firmar sobre una vista falsa (por ejemplo, un stream que no existe o ya está gastado).

### Cambios
1. `independent-chain.ts` exporta `fetchStreamUtxoIndependent(networkId, ref)` y la función pura `assertSameStreamUtxo(serverUtxo, independentUtxo)`.
2. `fetchStreamUtxoIndependent` usa Koios por defecto (`https://api.koios.rest/api/v1` en mainnet, `https://preprod.koios.rest/api/v1` en preprod), configurable con `VITE_INDEPENDENT_KOIOS_URL`. Petición: `POST {url}/utxo_info` con cuerpo `{"_utxo_refs":["<txHash>#<index>"],"_extended":true}`. Si la respuesta es un arreglo vacío, el UTxO está gastado o no existe: lanzar error. Esta ruta no pasa por el backend de LiquiVest.
3. `assertSameStreamUtxo` compara: dirección, lovelace, cada activo (política, nombre y cantidad) y los bytes del datum inline. Cualquier diferencia lanza `new Error("The stream UTxO differs from on-chain data. Not signing.")`.
4. En `doCoSignAndComplete`, antes de `verifySettlementTx`: llamar a `fetchStreamUtxoIndependent`, ejecutar `assertSameStreamUtxo` y usar el UTxO independiente como `streamUtxo` en la verificación. Si la consulta falla por cualquier motivo, abortar sin firmar (misma política de fallo cerrado que VF-25).
5. Documentar en el README del frontend la variable `VITE_INDEPENDENT_KOIOS_URL` y que debe apuntar a un proveedor que no sea el backend de LiquiVest.

### Tests (vitest del frontend)
Solo sobre `assertSameStreamUtxo` y el mapeo de la respuesta de Koios con datos simulados: coincide, cambia la cantidad de lovelace, cambia un activo, cambia el datum, respuesta vacía.

### Aceptación
`cd frontend && npx tsc --noEmit && npx vitest run` en verde y `grep -n "independent" frontend/src/components/StreamsTab.tsx` muestra la llamada antes de `verifySettlementTx`.

---

## VF-31 (P1) Tests de integración y de ataque con el nuevo formato

Archivo: `off-chain/src/attack.integration.test.ts` (y `contract.integration.test.ts` si usa `mutualEarlySettle`).

Cambios:
1. El control honesto de `MutualEarlySettle` ya debe emitir la salida de ahorro marcada (viene de VF-29; solo ajustar lo que haga falta).
2. Añadir el ataque 4: liquidación en la que quien arma la transacción omite por completo la salida de ahorro del locker y se queda con el remanente. El nodo debe rechazarla con un fallo de script (usar la misma regex estricta del ataque 1). Debe ir precedido de su control honesto.
3. No ejecutar contra Yaci: lo hará una persona (ver VF-13). Solo asegurarse de que `npx tsc --noEmit` pasa y que sin `INDEXER_URL` los tests siguen omitiéndose.

---

## VF-32 (P1) Documentación y cifras

Archivos: `spec/liquivest.md`, `spec/README.md`, `README.md`, `liquivest/README.md` si existe, `docs/mainnet-tickets.md` (solo notas), y los dos archivos de tickets sin commitear.

Cambios:
1. `spec/liquivest.md`: en la sección de `MutualEarlySettle`, añadir la regla de ahorro del locker tal como figura en el apartado 1 de este documento (incluida la excepción por colector igual al locker y los dos límites). Añadir a las tablas de pruebas: C29, C30, C31, R38 a R44 y P11, con una línea descriptiva cada una (copiar el comentario `//` que precede a cada test en `market_settle.test.ak` y `properties.test.ak`). Actualizar el encabezado `R1`-`R44`.
2. `spec/liquivest.md`, sección 3.1.1 y 7: sustituir la nota de VF-26 pendiente por "Resuelto: garantía on-chain del ahorro del locker más verificación de datos independientes en el cliente (VF-29, VF-30)".
3. Actualizar en README y spec las cifras: 107 tests Aiken, 13 094 checks con `--max-success 1000`, hash `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`, 9 096 bytes. Comprobar con `Select-String -Path README.md,spec/*.md -Pattern "03626afc|8 846|96 tests|12 084"`: no debe quedar ninguna ocurrencia.
4. Dejar claro en README que el despliegue público de Preprod sigue siendo el esquema anterior y que se redespliega en LV-21 con el hash nuevo.
5. `docs/mainnet-tickets.md`: en LV-05 añadir una línea con la regla nueva; en LV-21 añadir que el hash nuevo es `12d05dba…`.
6. Commit final de documentación incluyendo `docs/tickets-VF28.md` y este archivo.

### Aceptación
Los `Select-String` del punto 3 sin resultados y todos los tests de los cuatro paquetes en verde (`on-chain`, `off-chain`, `server`, `frontend`).

---

## 3. Lo que queda abierto
- VF-22, VF-23 y VF-24 (server) siguen sin ejecutar.
- VF-13: ejecutar los tests de integración contra Yaci con el script nuevo y guardar `docs/lv12-evidence.txt`.
- Redespliegue en Preprod y generación de `deployments/preprod.json` con el hash nuevo: va con LV-21.
