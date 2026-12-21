# panel-agentes

A read-only dashboard for local T3 Code sessions. It groups delegated tasks by parent, highlights unanswered questions and flags repeated tool calls. Run `npm run demo` with Node.js 24+ to explore nine synthetic sessions. No T3 account or model credentials are needed.

![Tres equipos simulados en el panel. El de API tiene un error de validación y una orden repetida nueve veces.](docs/demo.png)

[Vista móvil](docs/demo-mobile.png) · [Detección de bucles](src/data/metrics.ts) · [Pruebas](test/)

## Probar el panel con datos simulados

Necesitas Git y Node.js 24 o superior. La demostración utiliza únicamente módulos de Node y el código de este repositorio.

```sh
git clone https://github.com/pablosalme/panel-agentes.git
cd panel-agentes
npm run demo
```

Abre la dirección local que aparece en la terminal. En el grupo **API**, entra en **Consultar el estado del lote**. El detalle muestra nueve consultas iguales seguidas. El panel señala un posible bucle para que puedas revisar el historial. En **Modelos** hay una pregunta pendiente y en **Audio** puedes comparar una tarea activa con otra terminada.

La [demo](scripts/demo.ts) crea una base SQLite temporal con nueve sesiones ficticias. Abre un puerto libre en `127.0.0.1`, ignora las rutas de T3 y mantiene desactivadas las notificaciones. Pulsa **Ctrl+C** para cerrarla y borrar los datos temporales. La [prueba de aislamiento](test/demo.test.ts) comprueba este comportamiento.

## Cómo funciona

El panel abre la base local de T3 en modo de solo lectura y reconstruye las relaciones entre tareas. El servidor envía los cambios al navegador mediante Server-Sent Events. Las vistas de mapa, kanban y actividad del día permiten investigar errores y esperas sin enviar órdenes a los agentes.

## Arranque con tus propias sesiones

Requiere Node 24 o superior (usa `node:sqlite` y ejecuta TypeScript sin compilar). Probado con Node 26.

### Como servicio (lo normal)

Un LaunchAgent de usuario lo arranca al iniciar sesión y lo relanza si se cae; no depende de ninguna terminal ni sesión.

```sh
cd panel-agentes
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

Tres vistas (iconos arriba a la derecha, o las teclas `1`, `2` y `3`): mapa, kanban y Hoy. Pensado para una segunda pantalla: responde de un vistazo qué trabaja, qué te espera, qué está atascado o ha fallado y cómo va cada orquestador con sus hijos.

- **Contadores** grandes arriba, en el orden de esas preguntas: **Te espera** · **Problemas** (error, atascado o posible bucle) · **Trabajando** · **En cola** · **En pausa** · **Hecho**. Cada agente cuenta en uno solo (un atascado cuenta en Problemas, no en Trabajando). Te espera y Problemas se rellenan de color si hay algo; En pausa y Hecho van en gris. Te espera cuenta solo lo que te espera **a ti**; al lado, en pequeño, «+N» son los hijos que **esperan a su orquestador** (ver «Qué te espera»). En escritorio y tableta, clic en uno para ver solo eso (se pueden sumar varios; en el mapa oculta las fichas en las que ni el orquestador ni sus hijos cumplen); en el kanban en móvil son las pestañas.
- **Mapa de orquestadores** (por defecto). Es como se trabaja en T3: un orquestador por proyecto o subámbito que delega en hijos, el General que da de alta proyectos y el Supervisor que audita.
  - **Por urgencia**, en tres grupos y, dentro de cada uno, en el orden de `general.md`: **Te esperan o tienen problemas** (algo de la familia te espera, falló, está atascado o en bucle), **Trabajando** y **Quietos**. Los dos primeros comparten fila si caben (a 2560 px no quedan huecos).
  - **Ficha** de cada orquestador que no está quieto: ámbito (`marca/` atenuado, que encoge antes que `web`), insignias (campana ámbar con lo que te espera, insignia roja con los errores de la familia, reloj de arena o flechas con los atascos y bucles, campana discontinua con lo que espera al orquestador, «i» si tiene avisos de configuración), última actividad, modelo, tokens de la familia en pequeño, proyecto (solo si no repite el ámbito), tarea programada si tiene y el resumen de sus hijos con barra de colores y texto («2 trabajando · 1 hecho», a dos líneas como mucho) más los archivados contados aparte. Debajo, sus hijos vivos (sin el «ámbito · » del título) con los subagentes anidados: primero lo que te espera y los problemas, 4 y «Ver más». Si el que espera o falla es el propio orquestador, la ficha lo dice en una línea («Te espera: pregunta · hace 12 min»). Tinte ámbar si algo te espera, rojo si hay problemas, franja verde si algo trabaja; «parado 4 d» y colores apagados si lleva más de 48 h quieta.
  - **Quietos** (General y Supervisor incluidos, si no hacen nada): una fila compacta por orquestador, «nombre · última actividad · archivados»; clic abre su detalle.
  - **Sin orquestador**: threads de nivel superior que no cuelgan de ninguno, en el grupo que les toque.
  - **Avisos de configuración** (informativos y plegados por defecto, debajo de las fichas): orquestador del mapa que no existe o está archivado, título «Orquestador · X» fuera del mapa o con otro ámbito, ámbito repetido, orquestador sin fichero de estado e hijos cuyo padre ya no existe. Clic en un aviso abre ese thread.
  - **Entornos enlazados** (solo si hay alguno): etiqueta, permisos, estado (enlazado, con error, caducado, aislado o sin contacto reciente), último contacto, caducidad y la categoría del último error. Sus threads no se ven (ver «Entornos enlazados»).
  - Los archivados no se ven, pero se cuentan en cada ficha y al pie («307 archivados ocultos · mostrar»). Los cuenta el servidor: el navegador solo los recibe con «Ver archivados» (o, uno a uno, al abrir su detalle, los hijos archivados de un detalle o los que salen en «Hoy»).
- **Kanban por estado** con seis columnas (En cola, Trabajando, Te espera, En pausa, Hecho y Error) y tarjetas compactas: icono de tipo (orquestador, thread, hijo o subagente; el tooltip dice de quién es hijo), título a dos líneas, franja del color del estado, punto que late si trabaja, campana si te espera, chip de modelo con el color del proveedor (se oculta si la columna es estrecha), punto de color del proyecto, hijos sin contar los archivados (verde si alguno está activo), PR y tiempo desde la última actividad. Lo que pide atención se lee sin ratón, en una línea bajo la tarjeta: «Te espera: aprobación · hace 4 min», «Espera a su orquestador: pregunta», el error, «Sin actividad 42 min · lo que estaba haciendo» o «Posible bucle: Bash npm test ×9». En tableta, o con el detalle abierto, las columnas que no caben se desplazan y el borde se desvanece hacia el lado en el que hay más.
- **Orden y familias**: en cada columna, primero lo que te espera y luego lo más reciente. Los hijos que están en la misma columna que su padre van anidados debajo y se pliegan con su contador; en Pausa, Hecho y Error salen plegados por defecto. El orden es estable: lo que entra en una columna aparece arriba y lo que ya estaba no se mueve con cada actualización. Las columnas vacías quedan como una tira estrecha. Al pasar el ratón por una tarjeta se resalta su familia.
- **Hoy** (icono de calendario): arriba, **Siguen pendientes** (lo que te espera o espera a su orquestador ahora mismo, aunque empezara ayer). Debajo, la cronología del día desde las 00:00, de lo más nuevo a lo más viejo y con un separador por hora: qué arrancó (threads creados hoy), qué terminó (el último run completado de cada thread, con su duración; «Terminó un turno» si es de nivel superior, y «Terminó 4 turnos seguidos» si son varios seguidos del mismo thread), qué falló (cada run fallido, con el error enmascarado a dos líneas) y qué esperó a Pablo o a su orquestador (con lo que tardó: «resuelta en 3 min», «cancelada», «caducó» o «cerrada»; en presente si sigue pendiente). En escritorio, el título y lo que pasó van lado a lado. Arriba, los totales del día como filtros (se pueden sumar) y los tokens de hoy; sin filtros de la barra son los del servidor (todo el día, aunque la lista se corte en 600 sucesos), y con filtros, los de los sucesos que los pasan. Respeta los filtros de proyecto, proveedor, tipo y búsqueda; clic en un suceso abre el detalle. Se refresca con cada cambio (como mucho cada 3 s) y cada minuto.
- **Chips de proyecto** con su color y cuántos threads tiene; clic para filtrar. «No project» de T3 sale como «Sin proyecto».
- **Detalle** (clic en una tarjeta, una ficha o una fila): cajón lateral. A partir de 1100 px va acoplado: no tapa (el contenido deja sitio, la cabecera sigue a la vista y la ficha elegida se lleva a la vista); por debajo es un diálogo modal (a pantalla completa en móvil). Arriba, fija, la cabecera con el título, «Abrir en T3» y cerrar; debajo, en ámbar lo que te espera (con su propio «Abrir en T3») y en rojo el último error si falló. Luego estado, modelo, proyecto, «Fijado en T3» si lo está, papel en la organización (si está en el mapa, «Fichero de estado: hace 2 min»), avisos, tareas programadas, qué está haciendo, métricas, padre e hijos navegables (los archivados, plegados), cronología de mensajes y herramientas (40 por página, se refresca sola, cada resumen a cinco líneas) y «Más datos» con ids, rutas y fechas.
- **Métricas**: en las tarjetas de hijos y subagentes, la duración (del primer run al final del último, o hasta ahora si sigue; el tooltip añade el tiempo trabajando y los runs). Atascado si un agente en marcha lleva más de X minutos sin actividad nueva (X se cambia en Ajustes, 15 por defecto) y posible bucle si repite la misma llamada. En cada ficha del mapa, los tokens de la familia. En el detalle, sección «Métricas»: duración, tiempo trabajando, runs, tokens propios y de la familia con su desglose.
- **Ajustes** (icono de controles): proveedor, tipo, solo activos, ver archivados, minutos para dar a un agente por atascado y tamaño de letra (del 80 % al 200 %, con el porcentaje a la vista; todo el panel, rejillas incluidas, crece con él); abajo, el estado de las notificaciones, cuántos entornos enlazados hay y el esquema de T3. La búsqueda está en la barra (`/` la enfoca). Todo se recuerda en el navegador.
- **Vacíos**: se distingue «Conectando…», «Sin datos todavía», «No se puede leer la base de datos de T3» y «Nada con estos filtros» (con un botón «Quitar filtros»).
- **Datos caducados**: con T3 cerrado, la fuente caída o sin conexión con el panel, el punto de estado se pone gris (rojo si la fuente falla) con el motivo y la hora de los datos («T3 cerrado · datos de las 14:02»), el contenido y los contadores se ven desaturados y nada late. El banner del motivo va dentro de la cabecera fija (no se va con el scroll) y se anuncia a los lectores de pantalla.
- **Pestaña**: el título cuenta lo que te espera a ti («(2) Panel de agentes»; si no hay nada, los problemas o lo que trabaja) y el favicon lleva un punto ámbar si algo te espera y uno rojo si hay problemas. No dependen de los filtros. El favicon son cuatro SVG estáticos de `public/` (`favicon.svg`, `-espera`, `-error` y `-espera-error`): la CSP no admite `data:` en imágenes, y generarlo con canvas exigiría añadir `blob:` a `img-src`; con ficheros estáticos la CSP queda igual.
- **Colores**: un color, un significado. El ámbar solo es «te espera»; el rojo, error, atasco o bucle; el verde, trabajando. Los avisos de configuración, T3 cerrado y la reconexión van en neutro, y el icono de orquestador también. En tema claro, los textos cumplen WCAG AA (4,5:1; comprobado elemento a elemento en Chrome sin interfaz), y lo parado se atenúa por color, no por opacidad.
- **Teclado**: «Saltar al contenido» al empezar a tabular, foco visible también en el buscador, `1`, `2` y `3` cambian de vista (no dentro del buscador ni de los campos), el detalle recibe el foco al abrirse y lo devuelve al cerrarse con Esc. Nada se rehace entero en cada refresco (las fichas, las tarjetas y las secciones del detalle se reutilizan), así que no parpadea ni pierde el foco.
- **Responsive**: escritorio con columnas lado a lado; tableta con columnas que se desplazan con scroll-snap y asoman por la derecha; móvil (desde 390 px) con una columna cada vez, contadores en 3 × 2, objetivos táctiles de 40 px y sin scroll horizontal de página.
- Modo claro, oscuro o automático. Con «reducir movimiento» del sistema no hay animaciones.

## Qué te espera

Cada petición pendiente de T3 (pregunta, aprobación, secreto o enlace) se clasifica según quién puede resolverla (`classifyWait` en `src/data/model.ts`):

- **Te espera a ti**: aprobaciones de herramientas (comandos, cambios de ficheros), secretos y enlaces, las pida quien las pida; y cualquier petición de un orquestador (por título o por el mapa), de un thread de nivel superior o de un hijo cuyo padre ya no existe. Un tipo de petición desconocido también cuenta como tuyo, por si acaso.
- **Espera a su orquestador**: las preguntas de un hijo (delegado o subagente) cuyo padre existe; las contesta el orquestador con `t3_pending_request` sin pasar por ti. Si el padre no es un orquestador, el panel dice «Espera a su padre».
- **Escalado**: una pregunta de un hijo pasa a **Te espera a ti** (y te notifica) si su padre está archivado, si su padre está parado esperándote a ti o si lleva más de 10 minutos sin contestar. Los minutos se cambian con `PANEL_ESCALATE_MIN` (de 1 a 1440; también al instalar el servicio: `PANEL_ESCALATE_MIN=20 npm run service:install`) y salen en `/api/health`. En «Hoy», una pregunta que tardó más que eso cuenta como que te esperó a ti.
- **Varias peticiones a la vez** en un mismo thread: manda la más restrictiva (aprobación, secreto, enlace o tipo desconocido antes que una pregunta) y, dentro de eso, la más reciente.

Las dos salen en la columna Te espera, pero se distinguen: campana ámbar y fondo ámbar si es tuya; borde discontinuo y campana gris si es de su orquestador. En el detalle se explica el motivo («aprobación de herramienta: solo la puedes dar tú», «pregunta de un hijo: la puede contestar su orquestador»). En el mapa, la campana ámbar cuenta lo tuyo y la discontinua lo que espera al orquestador. El título de la pestaña («(2) Panel de agentes») y el punto ámbar del favicon cuentan solo lo tuyo.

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
- **Ficheros de estado** `~/.agentes/orquestadores/<ámbito>.md` y `~/.agentes/supervisor/estado.md`: solo se mira la fecha de modificación (para «Fichero de estado: hace 2 h» y el aviso de que falta). Su contenido no se lee: el formato de pendientes cambia de un fichero a otro («Pendientes», «Pendiente de Pablo», «Abierto: lo que debe hacer Pablo», secciones con fecha), mezcla historia con lo vigente y lleva decisiones y lecciones que no son para un panel. Lo que espera a Pablo de verdad son las peticiones pendientes de T3, que ya salen en «Te espera».
- **Tareas programadas** de la tabla `scheduled_tasks` de T3: título, programación, thread, próxima y última ejecución. Nunca el prompt ni los datos de webhook.
- **Pin, archivado, padres** y lo demás, de la misma base de T3.

## Seguridad y privacidad

- Servidor solo en `127.0.0.1`; rechaza cabeceras `Host` ajenas (421, protección contra DNS rebinding) y cualquier método que no sea GET/HEAD (405). Una ruta mal formada (`/%`, `//`) recibe un 400 y el proceso sigue; un fallo al recalcular se registra en el log y se reintenta.
- Sin CDNs ni recursos externos: CSP `default-src 'self'`, sin `'unsafe-inline'` en estilos ni `data:` ni `blob:` en imágenes (los estilos dinámicos van por CSSOM, que la CSP permite, y el favicon dinámico son SVG estáticos; comprobado en Chrome sin interfaz sin errores de CSP), y `Cross-Origin-Resource-Policy: same-origin`. No envía nada fuera.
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
