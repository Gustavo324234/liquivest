# Tercera ronda de verificación (2026-12-16): VF-11, VF-12 y VF-08

Alcance: revisión de código y de `spec/liquivest.md`. En esta ronda NO se ejecutaron `aiken check`, `tsc` ni `vitest`, ni se consultó el estado de git.

## 1. Resultado

| Ticket | Estado | Nota |
|---|---|---|
| VF-11 | OK en código | `verifySettlementTx` exige que `lockerAddress` tenga la credencial de `datum.schedule.locker`, y rechaza direcciones mal formadas. 3 tests nuevos cubren los tres casos. |
| VF-12 | OK en código, test débil | Filtra redeemers por propósito `spend`, exige exactamente uno para el input del stream y calcula el índice sobre inputs ordenados `(txId, index)`. El test del withdraw no distingue el código nuevo del viejo (ver VF-14). |
| VF-08 | OK | `spec/liquivest.md` §3.1.1 documenta la decisión: aceptar el riesgo, sin cambiar ABI ni hash, con mitigaciones operativas para Mainnet. |
| VF-13 | Pendiente | No existe `docs/lv12-evidence.txt`. Los tests de integración y de ataque contra Yaci siguen sin evidencia. |

## 2. Tickets nuevos

### VF-14 (P1) El test de withdraw falso no discrimina el código viejo del nuevo

Archivo: `off-chain/src/verify-settlement.test.ts`, test "VF-12: rejects a withdrawal Constr-9 redeemer masquerading as the stream redeemer".

Problema: el helper `buildRawTxCbor` codifica los redeemers que no son `spend` como `Constr 8`, así que el redeemer de withdraw nunca es `Constr 9`. Además el redeemer spend del test lleva `settleAmount - 1`. El test pasaría igual sin el filtro por propósito.

Cambios:
1. En `buildRawTxCbor`, permitir que cada redeemer indique su constructor (`constr?: number`), con valor por defecto 9 para `spend` y 8 para el resto.
2. En el test, usar un redeemer `withdrawal` en el índice 0 con `constr: 9` y `settleAmount: ADA_SETTLE`, y un redeemer `spend` en el índice 0 con `constr: 8` (por ejemplo `TransferBeneficiary`-like). Con el filtro por propósito debe rechazarse con `/redeemer/i`.
3. Verificar a mano que el test falla si se quita temporalmente el filtro `purpose === "spend"` del verificador (dejar constancia en el mensaje del commit, sin dejar el cambio).

Aceptación: `npx vitest run src/verify-settlement.test.ts` en verde (21 tests o más).

### VF-15 (P2) Spec: texto que contradice la limitación de Settings

Archivo: `spec/liquivest.md`.

Cambios:
1. §7, amenaza T8: la mitigación dice que `protocol_settings.read` "enforces" los límites. Reescribir: `read` hace fallar las operaciones que dependen de Settings cuando los valores están fuera de rango; no impide que se aplique la propuesta (ver §3.1.1).
2. §2, fila "Protocol Admin": "Cannot confiscate, redirect, or freeze user funds" es correcto para fondos, pero añadir "puede dejar inutilizables temporalmente las operaciones que leen Settings (§3.1.1)".
3. §9: el encabezado dice "R1–R35" y la lista llega a R37. Corregir el rango.

Aceptación: `grep -n "R1.R35" spec/liquivest.md` sin resultados; T8 menciona §3.1.1.

## 3. Veredicto para LV-13 a LV-16

Listo para delegar. Lo único abierto es VF-13 (evidencia de integración), que no bloquea escribir el backend porque los tests del servidor van con providers simulados, pero sí debe cerrarse antes de LV-20. VF-14 y VF-15 pueden hacerse en paralelo con LV-13.
