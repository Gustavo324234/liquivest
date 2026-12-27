# Ticket VF-13 (P0): evidencia de LV-12 contra un nodo real (Yaci DevKit)

Rama: `mainnet-prep`. Es un ticket de ejecución y evidencia: no se modifica código. Responder siempre en español.

## Objetivo
Ejecutar los tres archivos de tests de integración y de ataque contra un devnet Yaci local, con el script nuevo (hash `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`), y guardar la salida literal en `docs/lv12-evidence.txt`.

Lo que debe quedar demostrado:
1. `contract.integration.test.ts`: el ciclo completo con CIP-33 pasa, incluida la liquidación honesta `MutualEarlySettle` con la salida de ahorro del locker marcada con el datum.
2. `treasury.integration.test.ts`: pasa.
3. `attack.integration.test.ts`: los controles honestos se aceptan y los cuatro ataques (omitir comisión, comprar tras `end_time`, revocar a una stake key ajena, omitir el ahorro del locker) los rechaza el nodo con un fallo de script.

## Reglas
- No modificar ningún archivo de código, de tests ni `on-chain/`. Si algo falla, no se arregla aquí: se reporta (ver "Si algo falla").
- No usar `just docker-up`, `just dev` ni `just clean`: sus scripts reescriben `E:\Hackaton\liquivest\.env`. En su lugar se arranca el contenedor a mano y las variables de entorno se definen solo en la sesión de PowerShell. Los tests cargan `.env` con `override: false`, así que las variables de sesión tienen prioridad.
- No leer ni mostrar el contenido de `.env`; solo se compara su hash antes y después.
- Docker Desktop lo abre la persona usuaria. Si `docker version` falla, detenerse y pedirlo; no lanzar Docker Desktop por cuenta propia.

## Paso 1. Comprobaciones previas
```powershell
Set-Location E:\Hackaton\liquivest
git status --porcelain            # solo puede aparecer docs/ sin commitear
git log --oneline -1
docker version --format '{{.Server.Version}}'    # debe imprimir una versión
Get-NetTCPConnection -LocalPort 8080,10000 -State Listen -ErrorAction SilentlyContinue   # debe quedar vacío
$envHashBefore = (Get-FileHash .\.env).Hash      # guardar para el paso 6
```
Si el puerto 8080 o 10000 está ocupado, detenerse y avisar.

## Paso 2. Asegurar que el SDK usa el script nuevo
```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;" + $env:PATH
Set-Location E:\Hackaton\liquivest\on-chain
aiken build
Copy-Item plutus.json ..\blueprint\plutus.json -Force
Set-Location ..\off-chain
npm run bundle-blueprint
Select-String -Path src\blueprint.generated.ts -Pattern '"hash"' | Select-Object -First 1
```
Debe mostrar `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`. Si muestra otro hash, detenerse. (`blueprint/plutus.json` y `blueprint.generated.ts` están en `.gitignore`; no se commitean.)

## Paso 3. Arrancar el devnet sin tocar `.env`
```powershell
docker rm -f liquivest-yaci 2>$null
docker run -d --name liquivest-yaci -p 8080:8080 -p 10000:10000 --entrypoint bash bloxbean/yaci-cli:0.12.0 /app/yaci-cli.sh up --enable-yaci-store
```
La primera vez descarga la imagen; puede tardar varios minutos. Esperar a que esté listo (cadena avanzando y faucet operativo):
```powershell
$deadline = (Get-Date).AddSeconds(300); $ready = $false; $first = $null
while ((Get-Date) -lt $deadline -and -not $ready) {
  try {
    $b = Invoke-RestMethod http://localhost:8080/api/v1/blocks/latest -TimeoutSec 5
    if ($null -eq $first) { $first = [int]$b.height }
    if ([int]$b.height -gt $first) {
      Invoke-RestMethod -Method Post -Uri http://localhost:10000/local-cluster/api/addresses/topup -ContentType 'application/json' -Body '{"address":"addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t","adaAmount":2}' -TimeoutSec 20 | Out-Null
      $ready = $true
    }
  } catch { }
  if (-not $ready) { Start-Sleep -Seconds 3 }
}
if (-not $ready) { docker logs liquivest-yaci --tail 100; throw "El devnet no quedo listo" }
```

## Paso 4. Ejecutar los tests (en segundo plano)
Las pruebas pueden tardar varios minutos. Lanzarlas como proceso en segundo plano, escribiendo a un archivo, y consultar el avance cada 30 a 60 segundos.
```powershell
Set-Location E:\Hackaton\liquivest\off-chain
$env:INDEXER_URL = "http://localhost:8080/api/v1/"
$env:YACI_ADMIN_URL = "http://localhost:10000"
npx vitest run --reporter=verbose src/contract.integration.test.ts src/treasury.integration.test.ts src/attack.integration.test.ts *> E:\Hackaton\liquivest\docs\lv12-evidence.raw.txt
```
Si hay un fallo que parezca de temporización (por ejemplo un error de rango de validez en un control honesto, o un 500 del faucet), repetir una única vez. Un segundo fallo se reporta.

## Paso 5. Recoger el estado del devnet
```powershell
docker logs liquivest-yaci --tail 200 *> E:\Hackaton\liquivest\docs\lv12-devnet-tail.txt
```
Conservar este archivo solo si hubo fallos; si todo pasa, borrarlo.

## Paso 6. Desmontar y comprobar que nada quedó tocado
```powershell
docker rm -f liquivest-yaci
Remove-Item Env:INDEXER_URL, Env:YACI_ADMIN_URL
Set-Location E:\Hackaton\liquivest
(Get-FileHash .\.env).Hash -eq $envHashBefore     # debe imprimir True
git status --porcelain                              # solo archivos de docs/
```

## Paso 7. Redactar `docs/lv12-evidence.txt`
Crear el archivo en UTF-8 sin BOM, con una cabecera y después la salida íntegra:
```
LV-12 integration evidence (VF-13)
Fecha: <fecha y hora local>
Commit: <git rev-parse HEAD>
Script hash (blueprint.generated.ts): 12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353
Node: <node -v>   Docker server: <version>   Imagen: bloxbean/yaci-cli:0.12.0
Comando: npx vitest run --reporter=verbose src/contract.integration.test.ts src/treasury.integration.test.ts src/attack.integration.test.ts
Resultado: <N archivos, N tests pasados, N fallidos, N omitidos>

Controles honestos aceptados: <lista de nombres de test>
Ataques rechazados por el nodo: <lista de nombres de test>

---- salida completa ----
<contenido de lv12-evidence.raw.txt>
```
Luego borrar `lv12-evidence.raw.txt`. Escribir el texto con un editor de archivos, no con `echo` ni cadenas de PowerShell.

## Paso 8. Commit
Solo si todos los tests pasaron: commitear únicamente `docs/lv12-evidence.txt` con el mensaje `docs: add LV-12 integration evidence against Yaci (VF-13)`. No hacer push.

## Criterios de aceptación
- Los tres archivos de integración se ejecutan (ninguno omitido) y todos los tests pasan.
- En el archivo de evidencia aparece cada control honesto aceptado y cada ataque rechazado, con su nombre de test.
- `.env` intacto (el hash coincide) y el contenedor `liquivest-yaci` eliminado.
- El árbol queda con un solo archivo nuevo commiteado: `docs/lv12-evidence.txt`.

## Si algo falla
No modificar nada. Entregar al verificador:
1. El nombre del test que falla y el mensaje de error completo, tal como lo imprime vitest.
2. `docs/lv12-devnet-tail.txt`.
3. Si lo que falla es un control honesto (por ejemplo la liquidación `MutualEarlySettle` con ahorro marcado), copiar el texto exacto del error del nodo: es el hallazgo más importante, porque indicaría una discrepancia entre el SDK y el validador.
4. Si lo que falla es un ataque que el nodo acepta en lugar de rechazar, indicarlo con letras mayúsculas en el informe: es un fallo de seguridad.
No hacer commit en ninguno de estos casos.


---

## Anexo (2026-12-19): el faucet de `bloxbean/yaci-cli:0.12.0` falla en esta máquina

El primer intento del ejecutor se detuvo en el paso 3 y fue correcto: el faucet respondía 500 de forma persistente. El verificador lo reprodujo y acotó la causa.

### Diagnóstico
- El contenedor `0.12.0` arranca, la cadena avanza y Yaci Store sincroniza (altura 81 tras un `reset`), pero `POST /local-cluster/api/addresses/topup` devuelve `{"status":false,"message":"Topup failed"}` (HTTP 500) para cualquier dirección y cantidad (2, 5, 100 y 1000 ADA), también tras `POST /local-cluster/api/admin/devnet/reset`.
- Al arrancar, el log del contenedor muestra `Failed to download any yaci-store native variant`, `Plutus cost models update failed: Cannot invoke "String.length()" because "hexString" is null` y `Plutus cost models governance proposal failed`. El devnet informa Conway con `protocolMajorVer: 11`.
- `yaci-cli.log` no registra el error del faucet; `node.log` muestra una conexión local al socket que se cierra en cada intento (`BearerClosed`).
- Esta imagen se republicó el 2026-10-14. Hay disponible una etiqueta anterior: `bloxbean/yaci-cli:0.11.0-amd64` (656 MB).
- El devnet crea 20 direcciones con 10 000 ADA cada una (las claves aparecen en el log; son solo de devnet), pero los tests no las usan: financian sus carteras con el faucet.

Conclusión: es un problema de la imagen o del entorno de Docker, no del código de LiquiVest.

### Qué hacer ahora
1. **Lo ejecuta la persona usuaria, en su propia terminal** (la herramienta de comandos del ejecutor corta las ejecuciones largas a los 4 minutos y la descarga puede tardar más):
   ```powershell
   docker pull bloxbean/yaci-cli:0.11.0-amd64
   ```
2. Repetir el ticket desde el paso 3 cambiando la imagen por `bloxbean/yaci-cli:0.11.0-amd64` en el `docker run`, y comprobando que el faucet responde (la sonda de espera ya lo hace). Si el faucet responde, continuar con el paso 4 sin más cambios.
3. Si el faucet también falla con `0.11.0-amd64`, detenerse y reportar: en ese caso la alternativa es un ticket aparte para que los tests de integración financien sus carteras desde las direcciones del génesis (cambio solo de tests, con revisión del verificador).
4. Si `0.11.0-amd64` funciona, anotar en `docs/lv12-evidence.txt` la imagen usada y proponer (sin hacerlo) actualizar la etiqueta en `Justfile` y `devnet/README.md`.

### Notas para el ejecutor
- Los comandos que tarden más de unos minutos (por ejemplo `docker pull`) no los lances con la herramienta de comandos en primer plano: pide a la persona usuaria que los ejecute y espera su confirmación.
- Antes de reintentar, comprobar que no queda ningún contenedor: `docker ps -a`.
