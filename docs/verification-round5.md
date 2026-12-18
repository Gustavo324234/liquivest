# Quinta ronda de verificación (2026-12-16): VF-16..VF-21

Alcance: lectura de `server/src/**`, `README.md`, `.env.example` y `deploy/`, más `tsc` y `vitest` en `server/` (10 archivos, 84 tests en verde). Los tests de integración contra Yaci siguen pendientes (VF-13).

| Ticket | Estado | Nota |
|---|---|---|
| VF-16 | OK | `/utxos/{unit}` en Blockfrost, exactamente un UTxO con el NFT en Kupo, Blockfrost y Koios; tests con señuelo y NFT duplicado |
| VF-17 | OK | `isLiquiVestScriptUtxo` en `request` y `offer` |
| VF-18 | Parcial | Caché con single-flight bien; el limitador comparte cubo entre GET y POST (VF-22) y el README de nginx permite falsear la IP (VF-23) |
| VF-19 | OK | Tope global, `stream` suma al tope, `settle` valida script, locker y beneficiario |
| VF-20 | OK | `settlementId` atado a la ruta, id de transacción en `complete`, 409 con protocolo en pausa |
| VF-21 | OK | CORS con lista explícita, cabeceras, `systemd` endurecido |

Tickets derivados: `docs/tickets-VF22-VF24.md` (VF-22, VF-23, VF-24).
Revisión posterior del frontend (LV-17/LV-18): `docs/tickets-VF25-VF27.md`.
