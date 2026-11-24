# panel-agentes

Qué es: panel web local, en vivo y de solo lectura, con todos los agentes de T3 Code de este Mac (orquestadores, hijos delegados y subagentes nativos de cualquier proveedor) en un kanban, con sus relaciones padre-hijo.
Para quién: Pablo, para tenerlo abierto en el navegador o en una segunda pantalla.
Estado: v1 funcional (2026-11-23); rediseño responsive, mapa de orquestadores, servicio de launchd, detección de cambios de esquema, esperas por destinatario con notificaciones, métricas, vista Hoy y entornos enlazados (2026-11-24). Solo monitoriza; no controla agentes.

## Arranque

Requiere Node 24 o superior (usa `node:sqlite` y ejecuta TypeScript sin compilar). Probado con Node 26.

### Como servicio (lo normal)

Un LaunchAgent de usuario lo arranca al iniciar sesión y lo relanza si se cae; no depende de ninguna terminal ni sesión.

```sh
cd ~/dev/lab/panel-agentes
npm install                  # solo la primera vez (herramientas de desarrollo: tsc, biome)
npm run service:install      # genera el plist, lo carga y comprueba que responde
npm run service:status       # estado en launchd, salud, esquema y notificaciones
npm run open                 # lo abre en el navegador: http://127.0.0.1:4517
npm run service:uninstall    # lo descarga y manda el plist a la Papelera
```

- Plist: `~/Library/LaunchAgents/com.pablosalme.panel-agentes.plist`, generado desde el repo (no editarlo a mano: reinstalar). Se valida con `plutil` antes de instalarlo: si no es válido, no queda ningún plist. `RunAtLoad` y `KeepAlive` con `SuccessfulExit` en falso: launchd lo relanza solo si muere con error, como mucho cada 30 s (`ThrottleInterval`). Si el puerto está ocupado, el servidor lo dice en el log y sale con 0, así que no entra en un bucle de reinicios: cuando el puerto quede libre, `launchctl kickstart -k gui/$(id -u)/com.pablosalme.panel-agentes` (o al iniciar sesión).
- Ejecuta `src/server.ts` del repo con la ruta absoluta del primer `node` del PATH al instalar (por ejemplo `/opt/homebrew/bin/node`, que sobrevive a las actualizaciones de Homebrew). Si cambias de Node o mueves el repo, vuelve a instalar.
- Log: `~/Library/Logs/panel-agentes/panel.log` (arranque, cambios en el esquema de T3, notificaciones y errores). Al arrancar, si pasa de 5 MB, se copia a `panel.log.1` (sustituyendo el anterior) y se vacía: launchd lo tiene abierto en modo añadir, así que renombrarlo no serviría.
- Tras cambiar el código (o un `git pull`), reinícialo: `launchctl kickstart -k gui/$(id -u)/com.pablosalme.panel-agentes`.
- Variables al instalar: `PANEL_NOTIFY=0`, `PANEL_ESCALATE_MIN`, `PANEL_PORT`, `T3_DB`, `T3_USERDATA` y `PANEL_AGENTES_DIR` puestas al ejecutar `service:install` se copian al plist (por ejemplo `PANEL_NOTIFY=0 npm run service:install`).
- `service:install` se niega si el puerto lo ocupa otro proceso; si el servicio ya estaba cargado, lo reinstala. `service:status` mira el puerto del plist instalado (su `PANEL_PORT`), no el de la terminal.
- Diagnóstico a mano: `launchctl print gui/$(id -u)/com.pablosalme.panel-agentes`.

### A mano (desarrollo)

```sh
PANEL_PORT=4518 npm start    # Ctrl+C lo para; el 4517 lo usa el servicio
```

- Puerto: 4517 por defecto; `PANEL_PORT=4600 npm start` o `npm start -- --port 4600`. Si está ocupado, lo dice y sale.
- Escucha solo en `127.0.0.1`.
- Otras rutas: `T3_DB=/ruta/statev2.sqlite` o `T3_USERDATA=/ruta/userdata` si T3 guarda los datos en otro sitio; `PANEL_AGENTES_DIR=/ruta` si las reglas y el estado de los orquestadores no están en `~/.agentes`.
- Comprobaciones: `npm test`, `npm run typecheck`, `npm run lint` (o todo junto con `npm run check`).
- Rutas HTTP (todas GET): `/` (panel), `/api/events` (SSE en vivo), `/api/snapshot`, `/api/agents?ids=a,b` (agentes concretos, archivados incluidos), `/api/timeline?thread=…`, `/api/today` y `/api/health` (salud, esquema, esperas y notificaciones). `/api/events` y `/api/snapshot` no llevan los archivados salvo con `?archived=1`. En `/api/timeline`, `limit` (1-200) y `before` tienen que ser enteros: si no, 400.

## Qué muestra

Tres vistas (iconos arriba a la derecha): mapa, kanban y Hoy.

- **Mapa de orquestadores** (por defecto). Es como se trabaja en T3: un orquestador por proyecto o subámbito que delega en hijos, el General que da de alta proyectos y el Supervisor que audita. Responde de un vistazo qué orquestadores hay, cuáles trabajan, quién tiene hijos en marcha, qué te espera y quién lleva tiempo parado; el kanban lo dice por estado, pero no por quién.
  - Arriba, **General** y **Supervisor** con su papel y sus tareas programadas («cada día 21:00»).
  - **Avisos de configuración** (plegables): orquestador del mapa que no existe o está archivado, título «Orquestador · X» fuera del mapa o con otro ámbito, ámbito repetido, orquestador sin fichero de estado e hijos cuyo padre ya no existe. Clic en un aviso abre ese thread.
  - **Una ficha por orquestador**, en el orden del mapa: ámbito (`marca/` atenuado + `web`), proyecto, modelo, tarea programada si tiene, y el resumen de sus hijos con barra de colores y texto («1 en curso · 1 hecho», como lo escriben los orquestadores) más los archivados contados aparte. Debajo, sus hijos vivos con los subagentes anidados (4 y «Ver más»). Franja verde si algo de la familia trabaja, ámbar con campana si algo te espera, atenuada con «parado 4 d» si lleva más de 48 h quieta, un icono si tiene avisos y un pin si está fijado en T3 (dato neutro: desfijar un orquestador es una decisión, no un aviso).
  - **Sin orquestador**: threads de nivel superior que no cuelgan de ninguno.
  - **Entornos enlazados** (solo si hay alguno): etiqueta, permisos, estado (enlazado, con error, caducado, aislado o sin contacto reciente), último contacto, caducidad y la categoría del último error. Sus threads no se ven (ver «Entornos enlazados»).
  - Los archivados no se ven, pero se cuentan en cada ficha y al pie («307 archivados ocultos · mostrar»). Los cuenta el servidor: el navegador solo los recibe con «Ver archivados» (o, uno a uno, al abrir su detalle, los hijos archivados de un detalle o los que salen en «Hoy»).
- **Hoy** (icono de calendario): la cronología del día desde las 00:00, de lo más nuevo a lo más viejo. Qué arrancó (threads creados hoy), qué terminó (el último run completado de cada thread, con su duración; «terminó un turno» si es de nivel superior), qué falló (cada run fallido, con el error enmascarado) y qué esperó a Pablo o a su orquestador (cada petición, con lo que tardó en resolverse, «sigue pendiente», «cancelada», «caducó» o «cerrada» según su estado en T3). Arriba, los totales del día como filtros (se pueden sumar) y los tokens de hoy; sin filtros de la barra son los del servidor (todo el día, aunque la lista se corte en 600 sucesos), y con filtros, los de los sucesos que los pasan. Respeta los filtros de proyecto, proveedor, tipo y búsqueda; clic en un suceso abre el detalle. Se refresca con cada cambio (como mucho cada 3 s) y cada minuto.
- **Contadores** grandes por estado arriba: En cola, Trabajando (incluye a quien espera a sus hijos), Esperándote, En pausa, Hecho y Error. Esperándote cuenta solo lo que te espera **a ti** y late si hay algo; al lado, en pequeño, «+N» son los hijos que **esperan a su orquestador** (ver «Qué te espera»). En escritorio y tableta, clic en uno para ver solo esa columna (se pueden sumar varios); en el kanban en móvil son las pestañas.
- **Chips de proyecto** con su color y cuántos threads tiene; clic para filtrar.
- **Kanban por estado** con tarjetas compactas: icono de tipo (orquestador, thread, hijo o subagente; el tooltip dice de quién es hijo), título en una línea, franja del color del estado, punto que late si trabaja, campana si te espera, chip de modelo con el color del proveedor, punto de color del proyecto, hijos (verde si alguno está activo), PR y tiempo desde la última actividad. Lo demás sale en tooltips o en el detalle.
- **Orden y familias**: en cada columna, primero lo que te espera y luego lo más reciente. Los hijos que están en la misma columna que su padre van anidados debajo y se pliegan con su contador; en Pausa, Hecho y Error salen plegados por defecto. El orden es estable: lo que entra en una columna aparece arriba y lo que ya estaba no se mueve con cada actualización. Las columnas vacías quedan como una tira estrecha. Al pasar el ratón por una tarjeta se resalta su familia.
- **Detalle** (clic en una tarjeta o en la cabecera de una ficha): cajón lateral (a pantalla completa en móvil) con estado, modelo, proyecto, papel en la organización (ámbito, si está en el mapa, fecha de su fichero de estado), avisos, tareas programadas, qué está haciendo, «Abrir en T3», padre e hijos navegables (los archivados, plegados), cronología de mensajes y herramientas (40 por página, se refresca sola) y «Más datos» con ids, rutas y fechas.
- **Métricas**: en las tarjetas de hijos y subagentes, la duración (del primer run al final del último, o hasta ahora si sigue; el tooltip añade el tiempo trabajando y los runs). Reloj de arena rojo si un agente en marcha lleva más de X minutos sin actividad nueva (atascado; X se cambia en Ajustes, 15 por defecto) y flechas en círculo si parece en bucle. En cada ficha del mapa, los tokens de la familia y un aviso con cuántos de la familia están atascados o en bucle. En el detalle, sección «Métricas»: duración, tiempo trabajando, runs, tokens propios y de la familia con su desglose.
- **Ajustes** (icono de controles): proveedor, tipo, solo activos, ver archivados, minutos para dar a un agente por atascado y tamaño de letra; abajo, el estado de las notificaciones, cuántos entornos enlazados hay y el esquema de T3. La búsqueda está en la barra (`/` la enfoca). Todo se recuerda en el navegador.
- **Responsive**: escritorio con columnas lado a lado; tableta con columnas que se desplazan con scroll-snap; móvil (desde 390 px) con una columna cada vez y sin scroll horizontal de página.
- Modo claro, oscuro o automático. Con «reducir movimiento» del sistema no hay animaciones.
- Punto de conexión junto al título (verde: en vivo; ámbar: reconectando; rojo: fuente no disponible), aviso si T3 está cerrado y banner si el esquema de T3 no cuadra (qué falta exactamente).

## Qué te espera

Cada petición pendiente de T3 (pregunta, aprobación, secreto o enlace) se clasifica según quién puede resolverla (`classifyWait` en `src/data/model.ts`):

- **Te espera a ti**: aprobaciones de herramientas (comandos, cambios de ficheros), secretos y enlaces, las pida quien las pida; y cualquier petición de un orquestador (por título o por el mapa), de un thread de nivel superior o de un hijo cuyo padre ya no existe. Un tipo de petición desconocido también cuenta como tuyo, por si acaso.
- **Espera a su orquestador**: las preguntas de un hijo (delegado o subagente) cuyo padre existe; las contesta el orquestador con `t3_pending_request` sin pasar por ti. Si el padre no es un orquestador, el panel dice «Espera a su padre».
- **Escalado**: una pregunta de un hijo pasa a **Te espera a ti** (y te notifica) si su padre está archivado, si su padre está parado esperándote a ti o si lleva más de 10 minutos sin contestar. Los minutos se cambian con `PANEL_ESCALATE_MIN` (de 1 a 1440; también al instalar el servicio: `PANEL_ESCALATE_MIN=20 npm run service:install`) y salen en `/api/health`. En «Hoy», una pregunta que tardó más que eso cuenta como que te esperó a ti.
- **Varias peticiones a la vez** en un mismo thread: manda la más restrictiva (aprobación, secreto, enlace o tipo desconocido antes que una pregunta) y, dentro de eso, la más reciente.

Las dos salen en la columna Esperándote, pero se distinguen: campana ámbar y fondo ámbar si es tuya; borde discontinuo y campana gris si es de su orquestador. En el detalle se explica el motivo («aprobación de herramienta: solo la puedes dar tú», «pregunta de un hijo: la puede contestar su orquestador»). En el mapa, la campana ámbar cuenta lo tuyo y la discontinua lo que espera al orquestador. El título de la pestaña («(2) Panel de agentes») cuenta solo lo tuyo.

### Notificaciones de macOS

Cuando aparece algo nuevo que te espera a ti, el servidor manda una notificación de macOS («Panel de agentes» · proyecto · «Título» te espera: pregunta).

- Se mandan desde el servidor con `osascript` (`execFile` con el texto como argumentos de `on run argv`: nada se interpola en AppleScript ni en un shell). Se eligió el servidor y no la Notification API del navegador porque el panel corre como servicio de launchd: avisa aunque no tengas ninguna pestaña abierta, y al haber un solo emisor no se duplican con varias pestañas.
- No se repiten: una vez por petición (id de la petición de T3) y, como mucho, una por thread y minuto; la que frena ese límite avisa en cuanto pasa el minuto si sigue pendiente. Más de 3 a la vez se agrupan en una. Las preguntas de hijos a su orquestador no avisan hasta que escalan a ti.
- El texto pasa por el enmascarado de secretos, sin caracteres de control, y solo lleva título del thread, proyecto y tipo de petición (nunca el contenido de la pregunta).
- Se desactivan con `PANEL_NOTIFY=0` (`PANEL_NOTIFY=0 npm start`, o `PANEL_NOTIFY=0 npm run service:install` para el servicio). Ajustes dice si están activadas; no hay interruptor en el navegador porque el servidor solo acepta GET y no guarda estado. Cada aviso queda en el log.

## Métricas: qué es fiable y qué no

- **Duración** y **tiempo trabajando**: de los runs de T3 (`startedAt`, `completed_at`). Un hijo reutilizado para otra tarea suma todo su historial. Los subagentes nativos no tienen runs en T3 (59 de 59 en la BD real el 2026-11-24): su estado, su duración y su final en «Hoy» salen del ítem `subagent` de su padre (`childThreadId`, `status`, `startedAt`, `completedAt`), y cuentan como una ejecución.
- **Atascado**: en marcha (no esperando a sus hijos ni a nadie) y sin actividad nueva, suya ni de sus descendientes vivos, durante X minutos (un padre con un subagente en primer plano no sale atascado mientras el subagente trabaje). Un comando largo (tests, una compilación) también lo dispara; el aviso dice qué estaba haciendo para juzgarlo.
- **Posible bucle**: la misma llamada (herramienta y argumentos idénticos) al menos 8 veces entre las 20 últimas del run activo, solo mientras trabaja. Las ediciones se comparan por fichero y diff (hash de su longitud, cabeza y cola), no por el título: Grok titula todas «Changed files» y la mayoría no tienen título. Calibrado con la BD real el 2026-11-24: con ventanas de 20 dentro de cada run pasa en 3 de 298 threads en toda su historia (2 con la firma anterior). Es una pista: un sondeo legítimo («espera y mira») también la da. Se descartó «muchos runs seguidos»: los orquestadores reciben un run por cada hijo que termina y los hijos reutilizados acumulan decenas, así que no distingue un bucle de lo normal.
- **Tokens**: de `turnTokenUsage` de cada turno del proveedor (`orchestration_v2_projection_provider_turns`): entrada (incluida la leída de caché, que es casi toda) y salida. La familia suma el thread y sus descendientes sin cruzar a otro orquestador. Límites: Claude y Codex los dan; Grok, OpenCode (en parte) y Cursor no, y el panel dice cuántos turnos van sin datos. Los subagentes nativos no tienen turnos propios en T3. `otherUsage` no se suma: en la BD crece de turno en turno (es un acumulado sin documentar) y sumarlo multiplicaría el total.
- **Coste**: T3 no lo guarda en la BD, así que el panel no lo muestra. Hay un fichero de tarifas (`usage-model-rates.json`) que T3 usa para su propio cálculo, pero estimar el coste con él exigiría replicar su lógica de precios por modelo y caché; queda fuera.

## Fuente de datos: la base de datos de T3 en solo lectura

Se evaluaron dos opciones:

1. **API/WebSocket del servidor local de T3** (`127.0.0.1:3773`). Es un protocolo RPC interno sin documentar, cambia con cada versión y exige una sesión autenticada: el panel tendría que leer o fabricar credenciales de T3. Descartada.
2. **`~/.t3/userdata/statev2.sqlite` en solo lectura**. Elegida porque:
   - Es lo que el propio servidor de T3 usa para responder a `t3_thread_list`: las tablas `orchestration_v2_projection_*` ya tienen threads, runs, ítems, peticiones pendientes y subagentes, con un esquema versionado por migraciones.
   - No necesita credenciales ni tocar el servidor de T3.
   - Los archivados (316 de 336 threads el 2026-11-24) se leen aparte y se guardan en memoria: se releen solo si cambia su huella (cuántos hay, su última actualización y su último archivado) o cada minuto. Medido con la BD real: el recálculo pasó de 27 ms a 8 ms (58 ms la vez por minuto que se releen), y el estado que recibe el navegador sin «Ver archivados», de 543 KB a 57 KB.
   - SSE con contrapresión: si un navegador no lee a tiempo (`write()` devuelve false), no se le acumulan cambios; al drenar recibe un estado completo y, si en 30 s no drena, se le cierra la conexión (EventSource se reconecta solo). El informe del esquema solo viaja cuando cambia.
   - Los cambios se detectan sin abrir la BD: `stat` (inodo, tamaño y fecha) de `statev2.sqlite` y de su `-wal`, del mapa y de `server-runtime.json`, más si el proceso de T3 sigue vivo, cada 500 ms. Con cambios se recalcula y se envía al navegador por SSE solo lo que cambió. Cada 5 s se recalcula igualmente (con T3 cerrado, sin abrir la BD).

El estado de cada thread replica la lógica del servidor de T3 (`threadStatus` y `derivePendingBackgroundWork` de su bundle): run activo, último run «presentado» y trabajo en segundo plano que lo mantiene en `waiting`. Verificado el 2026-11-23: los 51 threads no archivados dieron el mismo estado que `t3_thread_list` uno a uno. Los subagentes nativos (sin runs) toman el estado del ítem `subagent` de su padre.

Garantías de solo lectura y huella en `~/.t3`:

- La conexión es `SQLITE_OPEN_READONLY` + `PRAGMA query_only` y solo está abierta mientras dura un recálculo o una petición (unos milisegundos); después se cierra. No retiene lecturas ni impide el checkpoint final de T3 al cerrarse.
- Si no existe `statev2.sqlite-wal`, nadie tiene la BD abierta (en modo WAL ese fichero existe mientras haya una conexión): se abre con `immutable=1`, que no crea `-wal` ni `-shm` ni toma bloqueos.
- Con T3 abierto, `-wal` y `-shm` son de T3 y el panel los usa unos milisegundos en cada recálculo.
- Con T3 cerrado (pid de `server-runtime.json` muerto) y la BD sin cambios, no se abre: se reutiliza lo último leído y solo se actualizan el mapa, la hora y el estado de T3. Si la BD cambia o se sustituye (otro inodo), se vuelve a leer.
- Única huella posible: si T3 se cerró sin limpiar su WAL (un cuelgue), al leer con ese `-wal` presente SQLite puede crear el `-shm` que falte.
- Qué lee además: `server-runtime.json` (solo `pid` y `serverVersion`, y solo cuando cambia el fichero), `desktop-last-started-version` si no hay versión, y `environment-id` (para los enlaces `t3-thread://`); de `~/.agentes`, solo `general.md` y la fecha de los ficheros de estado.
- No escribe nada en `~/.t3`, `~/.claude` ni `~/.agentes`.

No hace falta leer los transcripts de Claude Code: los subagentes nativos tienen sus propios threads en T3 con sus ítems.

### Cambios en el esquema de T3

`src/data/schema.ts` declara qué tablas y columnas usa cada función del panel y las compara con la BD real (`pragma_table_info`, solo lectura) al abrirla, cuando cambia `PRAGMA schema_version` o la versión de T3 y, en cualquier caso, cada minuto. También compara la versión del servidor (`serverVersion` de `server-runtime.json`) y la última migración (`effect_sql_migrations`) con las probadas: 0.1.11 y 102 «ThreadItemCounts».

- Si falta algo opcional (runs, peticiones, ítems, proyectos, PRs, tareas programadas…), esa parte sale vacía y el resto sigue: degradación parcial. El banner dice, por ejemplo, «falta la columna orchestration_v2_projection_runs.status (sin Estados (runs)). El resto funciona.».
- Si falta la tabla de threads o una de sus columnas básicas, el panel no puede leer nada: banner rojo con lo que falta y la versión encontrada frente a la esperada, y se conserva el último estado conocido.
- Si solo cambió la versión y todo lo que usa el panel está, no hay banner: sale en Ajustes, en `/api/health` y en el log.
- `/api/health` devuelve el informe (`schema.missing`, `schema.degraded`, `schema.found`, `schema.expected`) y el log lo escribe cada vez que cambia.

### Entornos enlazados

T3 guarda en la BD local solo el **enlace** a cada entorno remoto (tabla `peer_environment_links`: etiqueta, permisos, fechas, último contacto, último error y si está aislado). Ningún thread local lleva otro `environmentId` y no hay copia de los threads remotos: viven en la BD de ese entorno. Investigado el 2026-11-24 (la tabla estaba vacía: no había entornos enlazados).

- El panel lista los enlaces en el mapa y su número en Ajustes, sin leer nunca `secret_name` ni `urls_json` (nombre del secreto y direcciones, que pueden ser IPs internas). Del `last_error` solo manda la categoría, porque su texto puede llevar la dirección del entorno.
- No hay filtro por entorno porque todos los threads que ve son de este Mac.
- **No implementado**: ver los threads remotos exigiría conectarse al servidor de T3 del otro entorno con el secreto del enlace (o por SSH a su `statev2.sqlite`). Opciones si algún día hace falta: (a) correr otra copia de este panel en la VPS, solo en `127.0.0.1` de allí, y abrirla con un túnel SSH (`ssh -L 4518:127.0.0.1:4517 vps`), sin credenciales nuevas en este Mac; (b) que este panel lea por SSH la BD remota en solo lectura, que exige guardar una clave y queda descartado por seguridad.

### Organización de los agentes

- **Mapa** `~/.agentes/orquestadores/general.md`, en solo lectura y releído solo cuando cambia. El lector es tolerante: busca la sección «Mapa…» (o todo el fichero si no la hay) y acepta filas de tabla `| ámbito | id (notas) |` con columnas extra o viñetas `- ámbito: id`; una fila cuyo ámbito dice «supervisor» o «no orquesta» es el Supervisor. Si el fichero no existe o no se entiende, sale un aviso y los orquestadores se detectan por el título «Orquestador · X» (y el Supervisor por el título «Supervisor»).
- **Ficheros de estado** `~/.agentes/orquestadores/<ámbito>.md` y `~/.agentes/supervisor/estado.md`: solo se mira la fecha de modificación (para «Estado: hace 2 h» y el aviso de que falta). Su contenido no se lee: el formato de pendientes cambia de un fichero a otro («Pendientes», «Pendiente de Pablo», «Abierto: lo que debe hacer Pablo», secciones con fecha), mezcla historia con lo vigente y lleva decisiones y lecciones que no son para un panel. Lo que espera a Pablo de verdad son las peticiones pendientes de T3, que ya salen en «Esperándote».
- **Tareas programadas** de la tabla `scheduled_tasks` de T3: título, programación, thread, próxima y última ejecución. Nunca el prompt ni los datos de webhook.
- **Pin, archivado, padres** y lo demás, de la misma base de T3.

## Seguridad y privacidad

- Servidor solo en `127.0.0.1`; rechaza cabeceras `Host` ajenas (421, protección contra DNS rebinding) y cualquier método que no sea GET/HEAD (405). Una ruta mal formada (`/%`, `//`) recibe un 400 y el proceso sigue; un fallo al recalcular se registra en el log y se reintenta.
- Sin CDNs ni recursos externos: CSP `default-src 'self'`, sin `'unsafe-inline'` en estilos ni `data:` en imágenes (los estilos dinámicos van por CSSOM, que la CSP permite; comprobado en Chrome sin interfaz sin errores de CSP), y `Cross-Origin-Resource-Policy: same-origin`. No envía nada fuera.
- Todo el texto se pinta con `textContent` (sin HTML del servidor).
- Antes de salir del servidor (al navegador, a `/api/*` o a una notificación), títulos, proyectos, actividad, cronología, errores, pistas de bucle, tipos de petición, PRs, ámbitos del mapa, entornos y el informe del esquema pasan por un enmascarado de secretos (`src/data/mask.ts`):
  - claves con prefijo (`sk-…`, `ghp_…`, `github_pat_…`, `glpat-…`, `xai-…`, `hf_…`, `npm_…`, AWS, Google, Slack, Stripe, Resend), JWT y claves PEM;
  - cabeceras `Authorization` (`Bearer`, y `Basic`/`Token` si lo que sigue tiene forma de credencial), en cualquier capitalización, y cookies (`Cookie:`, `Set-Cookie:`, `--cookie`);
  - URLs con credenciales, `curl -u usuario:clave`, `--password VALOR`, `--token=VALOR`, `mysql -pVALOR` y `sshpass -p VALOR`;
  - asignaciones `password=…`, `api_key: "…"` (también entre comillas y con espacios) cuyo valor tiene forma de secreto: números (`"max_tokens": 200000`), booleanos y referencias (`${VAR}`, `process.env.X`) no se tocan;
  - direcciones internas: IPs privadas (10/8, 172.16/12, 192.168/16), hosts `*.local`, `*.internal` y `localhost` o `127.0.0.1` con puerto.
- El texto se enmascara entero y se recorta después (de la BD se leen 2000 caracteres más de los que se enseñan); si aun así llega cortado, las reglas aceptan el fin del texto como final del secreto.
- De un entorno enlazado con error solo sale la categoría (tiempo de espera agotado, conexión rechazada o inalcanzable, autenticación rechazada, error desconocido): el texto de T3 puede llevar la IP, el host o la URL.
- Los enlaces de PR solo se ponen si son `http:` o `https:`.
- El proyecto no guarda datos de T3: no hay caché en disco y los tests usan datos inventados.

## Límites conocidos

- Depende del esquema interno de T3 (probado con el servidor 0.1.11, migración 102). Si una actualización lo cambia, el panel dice qué tabla o columna falta y qué deja de funcionar (ver «Cambios en el esquema de T3»), pero hay que adaptar `src/data/queries.ts` y `src/data/schema.ts` para recuperarlo. Los cambios dentro de los JSON de `payload_json` no se detectan: si T3 renombra un campo, ese dato sale vacío sin aviso.
- La lógica de estado es una réplica simplificada: no excluye los runs silenciosos de `/compact` ni el caso de bloqueo por límite de uso, así que en esos casos raros puede diferir de T3.
- Solo ve los agentes de este Mac: de los entornos enlazados enseña el enlace, no sus threads.
- Las notificaciones de macOS salen a nombre de «Editor de Scripts» (las manda `osascript`); si no aparecen, hay que permitirlas en Ajustes del Sistema → Notificaciones. Al reiniciar el servicio solo avisa de lo que lleva menos de 2 minutos esperando.
- Una pestaña oculta sigue recibiendo datos, pero las animaciones solo se ven con la pestaña visible.
- El texto de «qué está haciendo» y de la cronología se recorta (400–600 caracteres) para no mover conversaciones enteras; se lee con 2000 de margen para enmascararlo antes de recortar.
- El enmascarado es por patrones: un secreto sin forma reconocible (una contraseña suelta en una frase, sin `password=` delante) no se detecta.

## Estructura

```
src/server.ts          arranque: puerto, fuente y escucha en 127.0.0.1
src/panel.ts           servidor HTTP + SSE (importable sin arrancar, con tests)
src/notify.ts          notificaciones de macOS de lo nuevo que te espera
src/open.ts            npm run open
scripts/service.ts     npm run service:install | service:uninstall | service:status
scripts/launchd.ts     plist del LaunchAgent y elección de node (puro, con tests)
src/data/source.ts     lector SQLite en solo lectura, huella de cambios, cronología
src/data/queries.ts    SQL
src/data/model.ts      estado → columna, tipo de agente, árbol, resúmenes
src/data/mask.ts       enmascarado de secretos
src/data/org.ts        mapa de orquestadores, papeles y avisos de configuración
src/data/schema.ts     tablas y columnas que usa el panel, comprobación del esquema de T3
src/data/metrics.ts    duración, tokens, atascos, bucles y la cronología de «Hoy»
src/data/environments.ts entornos enlazados (solo el enlace, sin secretos ni direcciones)
public/                index.html, styles.css, app.js y logic.js (piezas puras del cliente, con tests); sin dependencias
test/                  tests con fixtures inventadas (node --test); fixtures.ts tiene la BD inventada
```
