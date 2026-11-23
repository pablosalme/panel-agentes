# panel-agentes

Qué es: panel web local, en vivo y de solo lectura, con todos los agentes de T3 Code de este Mac (orquestadores, hijos delegados y subagentes nativos de cualquier proveedor) en un kanban, con sus relaciones padre-hijo.
Para quién: Pablo, para tenerlo abierto en el navegador o en una segunda pantalla.
Estado: v1 funcional (2026-11-23). Solo monitoriza; no controla agentes.

## Arranque

Requiere Node 24 o superior (usa `node:sqlite` y ejecuta TypeScript sin compilar). Probado con Node 26.

```sh
cd ~/dev/lab/panel-agentes
npm install        # solo la primera vez; instala herramientas de desarrollo (tsc, biome)
npm start          # sirve en http://127.0.0.1:4517
npm run open       # en otra terminal: lo abre en el navegador
```

- Puerto: 4517 por defecto. Para cambiarlo: `PANEL_PORT=4600 npm start` o `npm start -- --port 4600`. Si está ocupado, lo dice y sale.
- Escucha solo en `127.0.0.1`. Ctrl+C lo para.
- Otras rutas: `T3_DB=/ruta/statev2.sqlite` o `T3_USERDATA=/ruta/userdata` si T3 guarda los datos en otro sitio.
- Comprobaciones: `npm test`, `npm run typecheck`, `npm run lint` (o todo junto con `npm run check`).

## Qué muestra

- **Kanban** con seis columnas: En cola / arrancando, Trabajando (incluye a quien espera a sus hijos), Esperándote (preguntas, aprobaciones, secretos o enlaces pendientes), En pausa / idle, Hecho y Error / cancelado. Los archivados están ocultos salvo con el interruptor «Archivados».
- **Tarjeta**: tipo (orquestador, thread principal, hijo o subagente) con icono y color; proyecto; proveedor y modelo con un color por proveedor; qué está haciendo (última herramienta o mensaje en una línea); tiempo en el estado y desde la última actividad; hijos activos; PR enlazados; aviso destacado si te espera. Las que trabajan laten.
- **Conectores** padre → hijo dibujados sobre el tablero; siguen a las tarjetas cuando cambian de columna (animación FLIP). Verde discontinuo: hijo trabajando. Al pasar el ratón o seleccionar una tarjeta se resalta su familia (ancestros y descendientes) y se atenúa el resto. Se pueden ocultar o mostrar solo al señalar.
- **Árbol**: una ficha por orquestador o familia con sus hijos y subagentes anidados; debajo, los threads sin hijos.
- **Detalle** (clic en una tarjeta): metadatos completos, padre, raíz e hijos navegables, botón «Abrir en T3 Code» y cronología de mensajes y herramientas (40 por página, «Cargar más», se refresca sola).
- **Filtros**: texto (`/` enfoca la búsqueda), proyecto, proveedor, tipo, solo activos, archivados, modo compacto. Se recuerdan en el navegador.
- Modo claro, oscuro o automático; botones A− / A+ para leerlo a distancia.
- Indicador «En vivo» / «Reconectando» / «Fuente no disponible», hora del último cambio y aviso si T3 está cerrado.

## Fuente de datos: la base de datos de T3 en solo lectura

Se evaluaron dos opciones:

1. **API/WebSocket del servidor local de T3** (`127.0.0.1:3773`). Es un protocolo RPC interno sin documentar, cambia con cada versión y exige una sesión autenticada: el panel tendría que leer o fabricar credenciales de T3. Descartada.
2. **`~/.t3/userdata/statev2.sqlite` en solo lectura**. Elegida porque:
   - Es lo que el propio servidor de T3 usa para responder a `t3_thread_list`: las tablas `orchestration_v2_projection_*` ya tienen threads, runs, ítems, peticiones pendientes y subagentes, con un esquema versionado por migraciones.
   - No necesita credenciales ni tocar el servidor de T3.
   - Los cambios se detectan barato: `PRAGMA data_version` más tamaño y fecha del WAL, cada 500 ms. Con cambios se recalcula (unos 20 ms con 318 threads) y se envía al navegador por SSE solo lo que cambió. Cada 5 s se recalcula igualmente.

El estado de cada thread replica la lógica del servidor de T3 (`threadStatus` y `derivePendingBackgroundWork` de su bundle): run activo, último run «presentado» y trabajo en segundo plano que lo mantiene en `waiting`. Verificado el 2026-11-23: los 51 threads no archivados dieron el mismo estado que `t3_thread_list` uno a uno.

Garantías de solo lectura: conexión `SQLITE_OPEN_READONLY` + `PRAGMA query_only`, sin `immutable` (la BD está en WAL), consultas cortas en autocommit para no frenar los checkpoints de T3, y ninguna escritura en `~/.t3` ni en `~/.claude`. Solo se leen además `server-runtime.json` (únicamente el `pid`, para saber si T3 está abierto) y `environment-id` (para los enlaces `t3-thread://`).

No hace falta leer los transcripts de Claude Code: los subagentes nativos tienen sus propios threads en T3 con sus ítems.

## Seguridad y privacidad

- Servidor solo en `127.0.0.1`; rechaza cabeceras `Host` ajenas (protección contra DNS rebinding) y cualquier método que no sea GET/HEAD.
- Sin CDNs ni recursos externos: CSP `default-src 'self'`. No envía nada fuera.
- Todo el texto se pinta con `textContent` (sin HTML del servidor).
- Antes de salir del servidor, títulos, actividad y cronología pasan por un enmascarado de secretos (`sk-…`, `ghp_…`, `github_pat_…`, `Bearer …`, JWT, claves AWS/Google/Slack/Stripe, `password=…`, URLs con credenciales, claves PEM).
- El proyecto no guarda datos de T3: no hay caché en disco y los tests usan datos inventados.

## Límites conocidos

- Depende del esquema interno de T3 (versión 0.1.11 del servidor). Si una actualización lo cambia, el panel mostrará «Fuente no disponible» con el error de SQLite hasta adaptar `src/data/queries.ts`.
- La lógica de estado es una réplica simplificada: no excluye los runs silenciosos de `/compact` ni el caso de bloqueo por límite de uso, así que en esos casos raros puede diferir de T3.
- «Esperándote» incluye cualquier petición pendiente del thread, también preguntas de un hijo que el orquestador podría contestar.
- Solo ve los agentes de este Mac (no los entornos enlazados).
- Una pestaña oculta sigue recibiendo datos, pero las animaciones solo se ven con la pestaña visible.
- El texto de «qué está haciendo» y de la cronología se recorta (400–600 caracteres) para no mover conversaciones enteras.

## Estructura

```
src/server.ts          servidor HTTP + SSE (127.0.0.1)
src/open.ts            npm run open
src/data/source.ts     lector SQLite en solo lectura, huella de cambios, cronología
src/data/queries.ts    SQL
src/data/model.ts      estado → columna, tipo de agente, árbol, resúmenes
src/data/mask.ts       enmascarado de secretos
public/                index.html, styles.css, app.js (sin dependencias)
test/                  tests con fixtures inventadas (node --test)
```
