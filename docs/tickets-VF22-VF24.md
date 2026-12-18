# Tickets VF-22, VF-23 y VF-24 (listos para el ejecutor)

Rama de partida: `mainnet-prep`, con los cambios actuales ya commiteados. Paquete: `server/`.
Reglas comunes:
- No tocar `on-chain/`, `off-chain/src/` ni `frontend/`.
- No cambiar la API HTTP existente (rutas, cuerpos, códigos), salvo lo que diga cada ticket.
- Al terminar, desde `server/`: `npx tsc --noEmit` y `npx vitest run` deben quedar en verde. Pegar la salida en el PR.
- Un commit por ticket, mensaje en inglés (`fix(server): ...`).

Orden: VF-22, VF-23, VF-24.

---

## VF-22 (P1) Cubos separados para GET y POST en el limitador

Archivos: `server/src/ratelimit.ts`, `server/src/ratelimit.test.ts`.

### Problema
Hay un único cubo por IP. En cada petición, `limit` y `ratePerMs` salen del método de esa petición, así que un cliente que intercala un GET entre ráfagas de POST recupera fichas a la tasa de GET (120/min) y consigue unos 120 POST por minuto en vez de 20.

### Cambio en `ratelimit.ts`
1. Dentro del middleware, calcular la clase y la clave del cubo:
   ```ts
   const isPost = c.req.method.toUpperCase() === "POST";
   const limit = isPost ? options.postPerMin : options.getPerMin;
   const key = `${clientIp(c, options.trustProxy)}|${isPost ? "post" : "get"}`;
   ```
2. Usar `key` en lugar de `ip` en `buckets.get(...)` y `buckets.set(...)`. El resto de la lógica (relleno, `Retry-After`, consumo de una ficha) no cambia.
3. En el temporizador de limpieza, renombrar la variable del bucle a `key` (solo es el nombre; la limpieza sigue borrando por `lastRefillMs`).
4. No cambiar la firma de `createRateLimiter` ni de `clientIp`.

### Tests nuevos en `ratelimit.test.ts`
Seguir el patrón de los tests existentes (reloj inyectable `now`, `postPerMin = 20`, `getPerMin = 120`):
1. **Intercalar GET no regenera fichas de POST:** hacer 20 POST (todos 200), avanzar el reloj 10 000 ms, hacer 1 GET (200), y comprobar que el siguiente POST devuelve 429. (Con el código antiguo devolvía 200.)
2. **Independencia entre clases:** agotar 20 POST; un GET sigue devolviendo 200. Agotar 120 GET; un POST con cubo nuevo de otra IP sigue devolviendo 200.
3. **Recarga normal de POST:** tras 20 POST y avanzar 3 000 ms, el siguiente POST devuelve 200; el siguiente inmediato devuelve 429.
4. Mantener los 3 tests existentes sin cambios.

### Aceptación
`npx vitest run src/ratelimit.test.ts` con al menos 6 tests en verde; `server.test.ts` (test "request 121") sigue en verde.

---

## VF-23 (P1) README: no recomendar `$proxy_add_x_forwarded_for`

Archivo: `server/README.md`, sección "Deployment" (y, si aparece, la de "Rate limits and CORS").

### Problema
`$proxy_add_x_forwarded_for` de nginx añade la IP real al final de lo que envíe el cliente. El servidor lee el primer valor de `x-forwarded-for`, así que con `LIQUIVEST_TRUST_PROXY=1` un cliente puede elegir su IP y evitar el límite.

### Cambios (solo documentación)
1. Sustituir en el ejemplo de nginx la línea `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` por `proxy_set_header X-Forwarded-For $remote_addr;`.
2. Añadir justo debajo: "El proxy debe sobrescribir `X-Forwarded-For`, no añadir a lo que envía el cliente. Si no puede hacerlo, deja `LIQUIVEST_TRUST_PROXY=0` y limita por IP en el proxy."
3. Añadir en "Rate limits and CORS": "Con `LIQUIVEST_TRUST_PROXY=0` detrás de un proxy, todas las peticiones llegan desde `127.0.0.1` y comparten un único cubo."
4. En el ejemplo de Caddy, añadir una nota: "Caddy sobrescribe `X-Forwarded-For` con la IP del cliente mientras no configures `trusted_proxies`."

### Aceptación
`Select-String -Path server/README.md -Pattern "proxy_add_x_forwarded_for"` no devuelve resultados, y `Select-String ... -Pattern "remote_addr"` devuelve al menos una línea.

---

## VF-24 (P2) Tres mejoras menores

### VF-24a: Koios pagina la lectura de Settings

Archivos: `server/src/chain.ts` (`koiosFetchSettings`), `server/src/chain.test.ts`.

Problema: la consulta pide `limit=50&offset=0` y no sigue paginando; si hay más de 50 UTxOs en la dirección de Settings (por ejemplo señuelos baratos), el real puede quedar fuera.

Cambio:
1. Constantes nuevas: `KOIOS_SETTINGS_PAGE_SIZE = 50` y `KOIOS_SETTINGS_MAX_PAGES = 10`.
2. Bucle `for (let page = 0; page < KOIOS_SETTINGS_MAX_PAGES; page++)` con `offset = page * KOIOS_SETTINGS_PAGE_SIZE`, mismo `POST` y mismo cuerpo que ahora, acumulando `mapKoiosUtxo` en un array `candidates`.
3. Salir del bucle cuando la página trae menos de `KOIOS_SETTINGS_PAGE_SIZE` elementos. Si se agotan las 10 páginas sin salir, lanzar `ChainUnavailableError("Koios settings exceeded the page limit", 502)`.
4. Seguir validando que cada página sea un array (mismo error actual si no).
5. Al final, `return decodeSingleSettings(candidates, unit, network);` (sin cambios).

Tests nuevos (con `fetchImpl` simulado, mismo estilo que los tests Koios existentes):
- 60 UTxOs señuelo sin NFT en la primera página y el UTxO real en la segunda: se devuelve el real y se hicieron 2 peticiones (offsets 0 y 50).
- Una respuesta de 50 elementos seguida de otra de 50, repetida 10 veces: error 502 con el mensaje del límite.

### VF-24b: un único cerrojo para las acciones de demo

Archivo: `server/src/routes/demo.ts` (+ `server/src/server.test.ts` si algún test usa `lock:fund`, `lock:stream` o `lock:settle`).

Problema: `fund`, `stream` y `settle` usan cerrojos distintos (`lock:<acción>`), pero los dos primeros comparten el contador global del día; si coinciden, una de las dos actualizaciones se pierde.

Cambio:
1. Cambiar `const actionKey = \`lock:${demoAction}\`;` por `const actionKey = "lock:demo";`.
2. El `finally` ya borra `actionKey`; no tocar nada más.
3. Si algún test fija el nombre del cerrojo, actualizarlo a `lock:demo`.

Test nuevo: con un cerrojo `lock:demo` vigente, una petición de cualquiera de las tres acciones recibe 429 `"Demo sandbox is busy, retry shortly"`.

### VF-24c: `settle` cuenta contra el tope diario

Archivo: `server/src/routes/demo.ts` (+ tests en `server/src/server.test.ts`).

Cambio:
1. Constante nueva: `const DEMO_SETTLE_CHARGE_LOVELACE = 1_000_000;`.
2. En la rama `settle` (después de validar `streamRef` y `settleAmount`, antes de llamar a `service.settle`), añadir las mismas dos comprobaciones que usan `fund` y `stream`: si `addressUsed + DEMO_SETTLE_CHARGE_LOVELACE > demo.dailyLimitLovelace` responder 429 `"Daily settle cap reached for this wallet"`; si `globalUsed + DEMO_SETTLE_CHARGE_LOVELACE > demo.globalDailyLimitLovelace` responder 429 `"Daily demo cap reached"`.
3. Tras `service.settle` con éxito, escribir los dos contadores sumando `DEMO_SETTLE_CHARGE_LOVELACE` (mismo patrón que `stream`).
4. Actualizar `server/README.md`: "`settle` charges 1 ADA".

Tests nuevos: tras superar el tope global con llamadas a `settle` desde direcciones distintas, la siguiente recibe 429; una llamada fallida por validación (stream ajeno) no suma al contador.

### Aceptación de VF-24
`npx tsc --noEmit` y `npx vitest run` en verde, con al menos 6 tests nuevos entre `chain.test.ts` y `server.test.ts`.

---

## Qué debe entregar el ejecutor

1. Tres commits (VF-22, VF-23, VF-24) en `mainnet-prep`.
2. Salida de `npx tsc --noEmit` y `npx vitest run` pegada en el PR.
3. Aviso al verificador para la revisión final.
