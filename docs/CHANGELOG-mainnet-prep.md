# Registro de cambios: preparación para Mainnet (rama `mainnet-prep`)

Fecha del registro: 2026-12-19. Cubre la verificación de LV-01 a LV-12, la revisión del backend (LV-13 a LV-16) y del frontend (LV-17 y LV-18), y todos los tickets de corrección `VF-01` a `VF-33`. El prefijo `VF-` es de verificación y no choca con los `LV-` de `TICKETS_PLAN.md` y `mainnet-tickets.md`.

Roles: un modelo verificador revisa el código, ejecuta las comprobaciones y redacta tickets; otro modelo ejecutor los implementa. Los detalles de cada ronda están en los documentos listados al final.

## 1. Estado actual

| Área | Estado |
|---|---|
| On-chain | 107 tests Aiken en verde (13 094 checks con `--max-success 1000`). Hash `stream.spend` `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`, 9 096 bytes. ABI de datum y redeemer sin cambios. |
| `off-chain` | `tsc` limpio; 72 tests en verde, 3 omitidos (integración, requieren devnet). |
| `server` | `tsc` limpio; 84 tests en verde. |
| `frontend` | `tsc` limpio; 11 tests en verde. |
| Integración contra nodo real (LV-12) | Sin evidencia. VF-13 bloqueado por el faucet de Yaci; VF-13b en curso (ver apartado 5). |
| Despliegue | Preprod sigue con el esquema anterior (hash antiguo). Se redespliega en LV-21 con el hash nuevo. |

## 2. Cambios por componente

### On-chain
- **Regla nueva en `MutualEarlySettle` (VF-26, opción 3).** Con `savings = locked_qty - settle_amount`, si `savings > 0` el locker debe recibir al menos esa cantidad del activo del stream en salidas con la credencial de pago del locker, datum inline igual al `OutputReference` del stream y sin reference script. Si la credencial de pago del `fee_collector` es la del locker, se descuenta la comisión antes de comparar. Funciones nuevas en `rules.ak`: `paid_to_credential` y `expect_locker_savings`.
- **Tests:** 11 nuevos (C29-C31, R38-R44, P11 fuzz); se actualizaron los tests de liquidación existentes con la salida de ahorro para que cada negativo siga aislando su causa.
- **Límites documentados:** la cadena fija la credencial de pago pero no la clave de stake del locker (el datum no la guarda); un locker que sea script Plutus debe poder gastar una salida con ese datum; las liquidaciones construidas con el SDK anterior dejan de ser válidas.
- **Decisión VF-08 (Settings):** `settings_typed` solo exige `Constr(0,[_])`, así que una propuesta bien formada con valores fuera de rango puede dejar inutilizables `Revoke` y las operaciones de mercado hasta corregirla (`Claim` y `Cancel` no se ven afectados). Se aceptó el riesgo con mitigaciones operativas (multisig, timelock de 24 h); queda documentado en `spec/liquivest.md` §3.1.1.

### SDK (`off-chain`)
- **`strictUtxoReads` (VF-02):** cola de promesas por instancia; evita que el error de una llamada concurrente se atribuya a otra.
- **`mutualEarlySettle` (VF-03, VF-29):** exige `lockerAddress` y emite la salida de ahorro marcada con el datum del stream.
- **`verifySettlementTx` (VF-04, VF-11, VF-12, VF-29):** compara la dirección completa del locker, valida que `lockerAddress` pertenece al locker del datum, fija el redeemer (`Constr 9` con el monto acordado, propósito spend, índice sobre inputs ordenados lexicográficamente), rechaza continuaciones al script y replica la regla on-chain del ahorro.
- **Guardas de mainnet (VF-06):** `launchSettings` y `launchWalletConfigSettings` exigen autoridad `script`, `feeCollector` explícito y `applyDelay` mínimo de 24 h.
- **Reference script (VF-07):** `recipientAddress` obligatorio y distinto del pagador en mainnet; fallback al script inline con aviso si el UTxO desaparece.
- **Tests de ataque (VF-05, VF-31):** controles honestos para cada ataque, regex de error estricta y un cuarto ataque (omitir el ahorro del locker). Siguen sin ejecutarse contra un nodo.

### Backend (`server`)
- **Implementado (LV-13 a LV-16):** Hono + `node:sqlite`, proxy de proveedores con whitelist exacta, indexador de streams, hand-off de liquidaciones con firmas CIP-8 y sandbox de demo solo en Preprod.
- **Correcciones (VF-16 a VF-21):**
  - Lectura de Settings en Blockfrost, Kupo y Koios con comprobación de NFT y exactamente un UTxO (VF-16).
  - Comprobación de que el stream está en el script de LiquiVest (VF-17).
  - Limitador de tasa por IP y caché con una sola petición en vuelo para streams y Settings (VF-18).
  - Topes diarios por dirección y globales en el demo, validación de propiedad en `settle` (VF-19).
  - `settlementId` atado a la ruta, comparación del id de transacción en `complete`, 409 con el protocolo en pausa (VF-20).
  - CORS con lista explícita, cabeceras de seguridad y unidad `systemd` endurecida (VF-21).

### Frontend
- **Co-firma (VF-25):** exige `feeCollectorAddress`, usa la dirección conectada como `lockerAddress`, aborta ante cualquier error de verificación (incluido "datos no disponibles") y comprueba con `assertNoOwnInputs` que la transacción no gasta UTxOs propios, incluido collateral.
- **Datos independientes (VF-30):** `independent-chain.ts` consulta el UTxO del stream por Koios, fuera del backend, y compara dirección, lovelace, activos y datum; falla cerrado ante cualquier diferencia.
- **Textos y codificación (VF-27, VF-28):** cadenas en español corregidas, BOM eliminado y vitest añadido al frontend.

### Documentación y herramientas
- `spec/liquivest.md` y `spec/README.md`: tabla de verificación, T8 y fila de administrador corregidas, regla de ahorro del locker, tests nuevos y amenaza T10. README con las cifras actuales.
- `.gitattributes` y tres commits ordenados (VF-01); `Justfile` con variantes `[windows]` y `[unix]` (VF-10).

## 3. Tickets y estado

| Ticket | Tema | Estado |
|---|---|---|
| VF-01 | Congelar el trabajo en git | Hecho |
| VF-02 | `strictUtxoReads` con llamadas concurrentes | Hecho |
| VF-03 | Salida de ahorro en `mutualEarlySettle` | Hecho |
| VF-04 | Endurecer `verifySettlementTx` | Hecho |
| VF-05 | Controles honestos y regex de ataques | Código hecho; ejecución en VF-13 |
| VF-06, VF-07 | Guardas de mainnet y reference script | Hecho |
| VF-08 | Decisión sobre Settings | Hecho (aceptado y documentado) |
| VF-09, VF-10 | README desfasado, `just build` en Linux | Hecho |
| VF-11, VF-12 | `lockerAddress` ligado al datum; propósito del redeemer | Hecho |
| VF-13 | Evidencia de LV-12 contra Yaci | Bloqueado (faucet) |
| VF-13b | Financiar tests sin faucet | En curso (reconocimiento) |
| VF-14, VF-15 | Test de withdraw falso; spec | Hecho |
| VF-16 a VF-21 | Correcciones del backend | Hecho, salvo lo indicado en VF-22 y VF-23 |
| VF-22, VF-23, VF-24 | Cubos GET/POST separados, README de nginx, mejoras menores | Pendientes (`docs/tickets-VF22-VF24.md`) |
| VF-25 | Co-firma con fallo cerrado | Hecho |
| VF-26 | Garantía del ahorro del locker | Resuelto: opción 3 |
| VF-27, VF-28 | Textos corruptos, BOM, tests de `assertNoOwnInputs` | Hecho |
| VF-29 a VF-32 | SDK, frontend, tests de ataque y documentación de VF-26 | Hecho |
| VF-33 | IDs de test duplicados, cifras del README, holgura de comisión de red | Pendiente (`docs/tickets-VF33.md`) |

## 4. Commits principales (rama `mainnet-prep`)

| Hash | Mensaje |
|---|---|
| `790c293`, `151de5f`, `5bfaa12` | LV-13 a LV-16 (backend) |
| `9c885fc`, `d9adf68` | LV-17 y LV-18 (frontend) |
| `da7dd6b`, `355061c` | VF-15 (spec) y VF-14 (test) |
| `6fa8556`, `277f440`, `3968f74`, `77508c3` | VF-16/17, VF-18, VF-19, VF-21 |
| `1fc1bf5`, `62795b5` | Documentos de verificación y registro de VF-25 |
| `62903f6` | VF-25 |
| `f904eba`, `c00267e` | VF-27/28 |
| `547351b` | VF-26 on-chain |
| `a11df86`, `e18273a`, `16f2dd0`, `e7eff5d` | VF-29, VF-30, VF-31, VF-32 |

Los commits de VF-01 a VF-12 están en el mismo historial (`git log --oneline mainnet-prep`).

## 5. Pendiente y bloqueos

- **VF-13 / VF-13b (bloqueo):** el faucet de `bloxbean/yaci-cli:0.12.0` devuelve 500 (`Topup failed`) con cualquier dirección y cantidad, incluso tras `reset`; la imagen `0.11.0-amd64` no arranca Yaci Store por falta de Java. La vía en curso es que los tests de integración financien sus carteras sin faucet (wallet integrado de Yaci o cuenta de génesis, con el mnemonic solo por variable de entorno). Sin esa ejecución no hay evidencia de que el nodo acepte la liquidación honesta con la salida marcada ni de que rechace los cuatro ataques.
- **VF-22 a VF-24 (server):** el limitador comparte un cubo entre GET y POST (límite de POST evitable intercalando GET); el README recomienda `$proxy_add_x_forwarded_for` de nginx, que permite falsear la IP; mejoras menores en Koios, cerrojos del demo y tope de `settle`.
- **VF-33:** IDs `C` duplicados entre los tests nuevos y los existentes, cifra del README, nota sobre el blueprint empaquetado y holgura de comisión de red en el verificador.
- **LV-19 a LV-22:** despliegue con el hash nuevo, anti-drift de despliegues, CI y ceremonia de Mainnet.
- **Revisión pendiente:** el verificador aún no ha revisado en detalle LV-17 (frontend) más allá de lo cubierto por VF-25 y VF-30.

## 6. Lecciones y reglas del flujo de trabajo

- **Blueprint empaquetado:** `off-chain/src/blueprint.generated.ts` y `blueprint/plutus.json` están en `.gitignore`. `npx vitest run` no los regenera; usar `npm test` (que ejecuta `bundle-blueprint`) o `just build`. En la revisión de VF-26 los tests del ejecutor corrieron contra el script anterior y hubo que regenerarlos y repetirlos; con el script nuevo todo pasó.
- **Codificación:** texto en español escrito con `echo`, `Set-Content` o cadenas de PowerShell corrompió acentos y caracteres de control (`\f`, `\b`, `\a`). Escribir archivos con un editor, en UTF-8 sin BOM, y comprobar con búsquedas de `?` sospechosos.
- **Herramienta de comandos:** corta las ejecuciones largas a unos 4 minutos y a veces deja de responder. Los pasos largos (descargas de imágenes, arranques de devnet) los lanza la persona usuaria; el resto se ejecuta en segundo plano consultando el avance.
- **`.env`:** nunca se modifica ni se lee. Los scripts `just docker-up`, `just dev` y `just clean` lo reescriben y no se usan para estas pruebas; las variables de devnet se definen solo en la sesión de PowerShell.
- **Verificación independiente:** el ejecutor entrega salidas literales de `tsc` y `vitest`; el verificador las reejecuta y revisa los diffs antes de dar un ticket por cerrado.

## 7. Documentos de referencia en `docs/`

| Archivo | Contenido |
|---|---|
| `mainnet-tickets.md` | Backlog original LV-01 a LV-22 y estado de implementación del frontend |
| `verification-LV01-LV12.md` | Verificación inicial, tickets VF-01 a VF-10, segunda ronda (VF-11 a VF-13) y adenda para LV-13 a LV-16 |
| `verification-round3.md`, `verification-round4.md`, `verification-round5.md` | Rondas de VF-11/12/08, backend y VF-16 a VF-21 |
| `tickets-VF22-VF24.md` | Limitador, README de nginx y mejoras menores del servidor |
| `tickets-VF25-VF27.md`, `tickets-VF28.md` | Co-firma del frontend, textos corruptos, tests de `assertNoOwnInputs` |
| `tickets-VF29-VF32.md` | Opción 3 de VF-26: regla on-chain, SDK, datos independientes, documentación |
| `tickets-VF33.md` | Limpieza tras VF-26 |
| `tickets-VF13.md` | Evidencia de LV-12 contra Yaci, con anexo del fallo del faucet |
| `CHANGELOG-mainnet-prep.md` | Este registro |

El ticket VF-13b se entregó al ejecutor como texto completo en el chat y aún no está guardado como archivo en `docs/`.
