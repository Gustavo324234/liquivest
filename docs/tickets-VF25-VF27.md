# Tickets VF-25, VF-26 y VF-27 (revisión de LV-17/LV-18 en el frontend)

Rama de partida: `mainnet-prep`. Estos tickets tocan `frontend/` y `docs/`; no tocar `on-chain/` ni `off-chain/src/` (VF-26 es una decisión que no ejecuta el modelo).
Al terminar: `cd frontend && npx tsc --noEmit` en verde, un commit por ticket, mensajes en inglés.

Orden: VF-25, VF-27. VF-26 lo decide una persona o un modelo fuerte antes del despliegue en Mainnet.

---

## VF-25 (P0) El co-firmante no puede continuar si falla la verificación local

Archivo: `frontend/src/components/StreamsTab.tsx`, función `doCoSignAndComplete` (+ nuevo `frontend/src/settlement-guards.ts`).

### Problemas
1. Todo el bloque de verificación está dentro de `if (feeCollectorAddress) { ... }`. Si Settings no cargó y la dirección está vacía, el locker co-firma sin verificar nada.
2. Si `verifySettlementTx` falla con `unavailable`, el código muestra "servidor ya verificó" y continúa. El proveedor del frontend pasa por el backend, así que un servidor malicioso puede provocar ese error a propósito y lograr que el locker firme sin comprobación.
3. `lockerAddress` sale de `fresh.lockerAddress` (dato del servidor). Cuando el usuario es el locker, debe usarse su propia dirección conectada.
4. No hay una comprobación independiente del servidor de que la transacción no gasta UTxOs del usuario.

### Cambios
1. Quitar la condición `if (feeCollectorAddress)`. Si `feeCollectorAddress` está vacío, lanzar `new Error("Protocol settings not loaded; cannot verify the settlement")`.
2. Eliminar la rama que continúa cuando `e.unavailable`. Cualquier error de `verifySettlementTx` debe abortar la co-firma. En el caso `unavailable`, el mensaje debe ser: "No se pudo verificar la transacción con datos de la cadena. No se firmó. Reintenta." (en inglés en la variante `en`).
3. `cosignerRole === "locker"` solo en el paso 3, así que usar `lockerAddress: address` (la dirección conectada) en la llamada a `verifySettlementTx`. Antes de verificar, si `fresh.lockerAddress !== address`, lanzar `new Error("The server returned a different locker address than your wallet")`.
4. Crear `frontend/src/settlement-guards.ts` con una función `assertNoOwnInputs(wallet: BrowserWallet, txCbor: string): Promise<void>` que:
   - decodifica la transacción con `cst.Transaction.fromCbor(cst.TxCBOR(txCbor))` (`cst` se importa de `@meshsdk/core`) y obtiene los inputs de `body().inputs()` y los collateral inputs si existen;
   - obtiene `await wallet.getUtxos()` y `await wallet.getCollateral()` (UTxOs propios, que vienen de la wallet y no del servidor);
   - si algún input de la transacción coincide con uno propio (mismo `txHash` en minúsculas y mismo índice), lanza `new Error("The transaction spends your own UTxOs. Not signing.")`.
5. Llamar a `assertNoOwnInputs(wallet, fresh.txCbor)` justo después de `verifySettlementTx` y antes de `signTx`.
6. Mantener el resto del flujo (firma, `submitTx`, `completeSettlement`) sin cambios.

### Aceptación
- `npx tsc --noEmit` limpio.
- Si el frontend tiene vitest, añadir `settlement-guards.test.ts` con: input propio detectado, ningún input propio aceptado, hash en mayúsculas detectado. Si no tiene vitest, no añadirlo y dejar constancia en el PR.
- Revisión manual del diff: no queda ningún `catch` que continúe tras un error de verificación.

---

## VF-26 (DECISIÓN, persona o modelo fuerte) El locker depende de datos que le da el servidor

Contexto: `MutualEarlySettle` on-chain exige ambas firmas, pero no obliga a que el remanente (`locked - settleAmount`) llegue al locker. Esa protección existe solo en `verifySettlementTx`, que calcula el ahorro esperado con `streamUtxo.output.amount`. En `StreamsTab`, ese `streamUtxo` sale de la lista de streams que entrega el backend. Si el backend está comprometido, puede mostrar un stream con un monto menor que el real; el locker co-firmaría una transacción en la que el constructor se queda con la diferencia.

Opciones:
1. **Datos independientes (sin tocar el validador):** en el paso 3, resolver el UTxO del stream por una ruta que no pase por el backend (proveedor directo configurado por el usuario, o dos proveedores y comparar), y pasar ese UTxO a `verifySettlementTx`. El resto de las comprobaciones de LV-18 sigue igual.
2. **Obligación on-chain:** exigir en `MutualEarlySettle` que se pague al locker al menos `locked_qty - settle_amount` en el activo del stream. Cambia el ABI y el hash antes de la primera publicación en Mainnet; requiere `aiken check`, tests nuevos, rehacer blueprint y volver a tocar `verify-settlement.ts`.
3. **Ambas.** Recomendado si se acepta el coste de la opción 2, porque quita la dependencia de que cada cliente verifique bien.

Entregable: nota en `spec/liquivest.md` (sección 3.1 o 7) con la opción elegida. Hasta entonces no se despliega en Mainnet.

---

## VF-27 (P2) Caracteres corruptos en `StreamsTab.tsx` y en `docs/mainnet-tickets.md`

### Problema
Los textos nuevos añadidos en la última sesión llegaron con la codificación rota:
- `frontend/src/components/StreamsTab.tsx`: cadenas en español con `?` en lugar de la letra o signo original, por ejemplo `liquidaci?n`, `Din?mico`, `Tesorer?a`, `m?n`, `env?a`, `Descuento Din?mico ? MutualEarlySettle`, `Comisi?n`, y `?` en lugar de `—` o `·`.
- `docs/mainnet-tickets.md`, sección final "Estado de implementacion (actualizado 2026-12-17...)": hay caracteres de control (formfeed, backspace) donde iban `\f`, `\b` y `\a` de rutas y nombres (`rontend/src/...` en vez de `frontend/src/...`, `uyout` en vez de `buyout`, `skAmount` en vez de `askAmount`), y `?` en lugar de los signos de verificación y flechas.

### Cambios
1. En `StreamsTab.tsx`, buscar con `Select-String -Path frontend/src/components/StreamsTab.tsx -Pattern '\?[a-záéíóú]|[a-záéíóú]\?|\? '` y corregir cada cadena a su forma correcta con tildes, `—` y `·` donde correspondan. No cambiar ningún texto en inglés ni la lógica.
2. En `docs/mainnet-tickets.md`, reescribir la sección final "Estado de implementacion" completa, con los nombres de archivo correctos (`frontend/src/utils.ts`, `frontend/src/components/FactoringMarketTab.tsx`, `buyout`, `askAmount`, `askPolicy`, `askName`, `asset`, `lockerAddress`, etc.). Escribirla con un editor o con `[IO.File]::WriteAllText(ruta, texto, (New-Object Text.UTF8Encoding $false))`, no con `echo`, `Set-Content` ni cadenas entre comillas dobles de PowerShell, que interpretan `\f`, `\b` y `\a`.
3. Comprobar que ningún archivo del repo conserva el problema:
   `Get-ChildItem -Recurse -Include *.ts,*.tsx,*.md -Path frontend/src,docs | Select-String -Pattern "[\x00-\x08\x0B\x0C\x0E-\x1F]"` sin resultados, y `Select-String -Path frontend/src/components/StreamsTab.tsx -Pattern 'liquidaci\?n|Din\?mico|Tesorer\?a'` sin resultados.
4. Guardar todo en UTF-8 sin BOM.

### Aceptación
`npx tsc --noEmit` limpio en `frontend/`, los dos comandos de comprobación sin resultados, y revisión visual de la sección reescrita.
