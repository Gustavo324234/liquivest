# Ticket VF-28 (P1): cierre de VF-25 y VF-27

Rama de partida: `mainnet-prep` (árbol limpio, último commit `62795b5`). Solo tocar `frontend/`. Al terminar: `cd frontend && npx tsc --noEmit` en verde y, tras el paso 3, `npx vitest run`. Un commit por paso, mensajes en inglés.

## Paso 1. Texto todavía corrupto (resto de VF-27)

Archivo: `frontend/src/components/StreamsTab.tsx`, línea 211, dentro de `doCoSignAndComplete`.

Problema: queda `"No se pudo verificar la transacci?n con datos de la cadena. No se firm?. Reintenta."`. La comprobación de VF-27 solo buscaba tres palabras y no lo detectó.

Cambio: dejarlo exactamente como `"No se pudo verificar la transacción con datos de la cadena. No se firmó. Reintenta."`. Editar con una herramienta de edición de archivos (no con `echo`, `Set-Content` ni cadenas de PowerShell) y guardar en UTF-8.

Comprobación (debe dar cero líneas):
`Get-ChildItem -Recurse -Include *.ts,*.tsx -Path frontend/src | Select-String -Pattern '[a-záéíóúñ]\?[ .,]'`
Si aparece alguna línea que sea código legítimo (por ejemplo `?.` o un ternario), ignorarla; si es texto de interfaz, corregirla.

## Paso 2. Quitar el BOM

Archivo: `frontend/src/settlement-guards.ts` empieza con los bytes `EF BB BF`. Reescribirlo en UTF-8 sin BOM, con `[IO.File]::WriteAllText(ruta, texto, (New-Object Text.UTF8Encoding $false))`, sin cambiar el contenido. Comprobar que los primeros bytes ya no son `EF BB BF`.

## Paso 3. Test de `assertNoOwnInputs`

Problema: la función no tiene ningún test. Depende de la forma exacta de la API de `cst` (por ejemplo el acceso a `collateral()` está hecho con un `as unknown as`). Si el nombre no existe, la comprobación de collateral se omite en silencio. Con collateral propio incluido, la persona que co-firma podría perderlo si la transacción falla en fase 2.

Cambios:
1. Añadir `vitest` a `devDependencies` de `frontend/package.json` con la misma versión que usa `off-chain/package.json`, el script `"test": "vitest run"`, y un `vitest.config.ts` mínimo con `environment: "node"` e `include: ["src/**/*.test.ts"]`.
2. Crear `frontend/src/settlement-guards.test.ts`. Para construir la transacción de prueba, copiar el helper `buildRawTxCbor` de `off-chain/src/verify-settlement.test.ts` (reducido a lo necesario: inputs y collateral inputs) y usar una wallet simulada con `getUtxos()` y `getCollateral()`.
3. Casos:
   - Un input de la transacción coincide con un UTxO de la wallet: lanza `"The transaction spends your own UTxOs. Not signing."`.
   - Un collateral input coincide con un UTxO de `getCollateral()`: lanza el mismo error. Si este caso falla porque `body.collateral` no existe con ese nombre, corregir el acceso en `settlement-guards.ts` hasta que pase (revisar los métodos reales de `cst.TransactionBody` con `Object.getOwnPropertyNames(Object.getPrototypeOf(body))`) y quitar el cast `as unknown as`.
   - Ningún input coincide: no lanza.
   - El hash del UTxO propio en mayúsculas y el de la transacción en minúsculas: lanza (comparación sin distinguir mayúsculas).
   - Wallet sin `getCollateral`: no lanza si no hay coincidencia con `getUtxos()`.

## Aceptación

- `npx tsc --noEmit` y `npx vitest run` en `frontend/` en verde, con al menos 5 tests.
- Comprobación del paso 1 sin resultados y BOM eliminado.
- Árbol limpio tras los commits.

## Nota

VF-26 sigue abierto y es una decisión, no una tarea de este ticket.
