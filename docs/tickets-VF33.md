# Ticket VF-33 (P2): limpieza tras VF-26

Rama de partida: `mainnet-prep` (árbol limpio, último commit `e7eff5d`). No tocar la lógica de `on-chain/validators/liquivest.ak` ni `rules.ak`. Responder siempre en español.

## Paso 1. IDs de test duplicados

Problema: los tests nuevos `c29`, `c30` y `c31` de `on-chain/validators/market_settle.test.ak` repiten IDs que ya existen (`c29` Partial Claim y `c30` CIP-33 en `spec/liquivest.md`, y `c29` en `claim_revoke.test.ak`).

Cambios:
1. Antes de renombrar, buscar el ID `C` más alto que exista en la spec y en todos los `*.test.ak` (`Select-String -Path on-chain/validators/*.ak,spec/liquivest.md -Pattern '\bc\d+_|\| C\d+'`). Llamar `N` a ese máximo.
2. Renombrar los tres tests nuevos de `market_settle.test.ak` a `c{N+1}_...`, `c{N+2}_...` y `c{N+3}_...` (mismo sufijo descriptivo) y su comentario `// C..`.
3. Actualizar en `spec/liquivest.md` las filas correspondientes (hoy aparecen como C29-C31 con el nombre de función) para que usen los IDs nuevos, y ajustar el encabezado del rango de `C`.
4. No renombrar los tests antiguos.

Aceptación: `cd on-chain && aiken fmt --check && aiken check` con 107 tests en verde, y ningún ID `C` repetido (comprobar con el mismo `Select-String`).

## Paso 2. Cifras del README

`README.md` ya no dice "59 Off-Chain Unit Tests". Sustituir por "72 off-chain unit tests (3 integration files need a devnet)". Comprobar la cifra con `cd off-chain && npm test` (no `npx vitest run`: `npm test` ejecuta antes `bundle-blueprint`).

## Paso 3. Nota sobre el blueprint empaquetado

En `README.md` y `server/README.md`, sección de desarrollo, añadir: "Tras cambiar `on-chain/`, ejecuta `just build` (o copia `on-chain/plutus.json` a `blueprint/plutus.json`) y después `npm test` en `off-chain/`. `npx vitest run` no regenera `src/blueprint.generated.ts` y puede probar contra un script antiguo."

## Paso 4 (opcional). Quitar la holgura de comisión de red en `verifySettlementTx`

Archivo: `off-chain/src/verify-settlement.ts`. El bloque `adjustedLockerSavings` suma `txFee` a lo recibido por el locker cuando el co-firmante es el beneficiario y el stream es ADA. Con la regla on-chain nueva, la cadena exige el ahorro completo sin esa holgura, así que una transacción que solo la cumpla con ella sería rechazada por el nodo. Cambio: usar `effectiveLockerSavings` directamente y borrar `txFee` y `adjustedLockerSavings`. Ajustar los tests que dependan de esa holgura (si alguno falla, el fallo indica que el fixture está sin el ahorro completo y hay que corregirlo en el fixture).

## Aceptación
`on-chain`: 107 tests en verde. `off-chain`, `server` y `frontend`: `npx tsc --noEmit` y los tests en verde. Un commit por paso, mensajes en inglés.
