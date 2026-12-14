# Gestor de invitaciones: arquitectura v1

Esta fase incorpora un dominio y dos adaptadores de persistencia **sin activarlos**. No hay pantalla, trigger HTTP, lectura dinámica desde React, subida de archivos ni aprovisionamiento. Desplegar este código no pide una tabla nueva y no cambia los eventos aceptados por el RSVP.

## Contratos y flujo

El cargador Vite sigue leyendo los JSON de `src/data/invitations/{events,demos}`. Esos archivos son la única fuente de slugs/UUID estáticos: `api/scripts/generate-static-invitation-slugs.mjs` los recorre en `prebuild`, `pretest` y `pretypecheck` de la API y genera `api/src/invitations/staticSlugs.generated.ts` (ignorado por git). Functions compila ese artefacto sin depender de `import.meta.glob` ni leer el frontend en runtime. La parte pura del validador y los tipos de contenido viven en `api/src/invitations/{parse,content,names}.ts`: así entran en la compilación autónoma de Functions y React usa los mismos campos sin importar Azure, Node ni el repositorio. El registro visual y el componente Rose Gold permanecen en el frontend. La UI sigue recibiendo `Invitation`. Los archivos estáticos no necesitan convertirse a v1.

| Nivel | Campos y responsabilidad |
| --- | --- |
| Identidad | `eventId`: UUID generado por el servidor al crear; no forma parte del contenido editable. Es también la futura clave RSVP. |
| Contenido v1 | `schemaVersion`, `slug`, `templateId`, `event` (tipo, título, protagonistas en `hostName`, fecha, hora, offset, sede y enlace), zona IANA canónica `timeZone`, `additionalLocations` opcionales. Se calcula un instante UTC con `date`, `time` y `utcOffset`, se vuelve a convertir a campos numéricos de la zona y debe reproducir exactamente fecha, hora, segundos cero y offset. |
| Presentación | `theme`, `features`, `content`, `gallery`, `music`, `rsvp`, `seo` reutilizan el contrato existente. El parser proyecta los campos conocidos, no conserva un JSON arbitrario del navegador. Una plantilla desconocida no es publicable; `schemaVersion` versiona el documento, no el código React. |
| Agregado privado | `draft`, último snapshot `published`, `state`, `publicationVersion`, `createdAt`, `updatedAt`, `publishedAt` y `updatedBy`. Fechas UTC del servidor y último `userId` SWA validado, nunca correo ni identidad recibida del formulario. ETag opaco fuera del contenido. No es un historial de auditoría. |

`StoredInvitations` implementa `InvitationRepository`. `inspect` devuelve el agregado a un operador; sirve para edición y futura previsualización privada sin escribir un estado `preview`. `published(slug)` devuelve únicamente una proyección del snapshot activo, nunca el agregado, ETag, fechas administrativas, operador ni un borrador. Es un método interno, no un endpoint.

| Operación | Resultado |
| --- | --- |
| Crear | Nuevo UUID, `draft`, versión pública 0, sin copia pública. El borrador puede omitir hora/sede; requiere un contenido mínimo válido. |
| Guardar | Reemplaza el borrador. Si la invitación ya está publicada conserva su estado, versión, fecha y URL públicas anteriores. |
| Publicar o republicar | Revalida con las reglas de publicación, copia el borrador, incrementa versión y cambia slug visible en el mismo commit. No modifica su UUID. |
| Archivar | Desde borrador o publicada, deja de resolverse públicamente. Estado terminal en v1; conserva las referencias privadas y la última publicación si existía. No borra confirmaciones. |

Toda edición, publicación o archivo exige el ETag exacto leído. No se acepta `*`. Ante conflicto se relee y se pide al operador reconciliar cambios; no reintentar a ciegas.

### Tiempo local y DST

`timeZone` debe ser un nombre IANA canónico aceptado por ICU en la forma exacta devuelta por el runtime (`America/Montevideo`, no una variante con otra capitalización ni un alias). `time` y `utcOffset` son indivisibles: un borrador puede omitir ambos, pero no informar solo uno. La validación no interpreta textos como `GMT-03:00`; usa `Intl` únicamente para obtener campos numéricos de calendario del instante en la zona y exige una conversión de ida y vuelta exacta. Así se rechazan horarios que no existen al adelantar el reloj y offsets que no corresponden a ese instante. En un horario ambiguo al atrasar el reloj, el offset explícito es la política de desambiguación: se acepta únicamente si selecciona una ocurrencia real; ambas ocurrencias pueden ser válidas con sus respectivos offsets y cualquier otro offset se rechaza. Las reglas dependen de la base IANA/ICU del runtime Node aprobado. El snapshot conserva el offset validado; si cambia una ley horaria, una reedición futura debe revalidar y corregirlo explícitamente.

### Escritura confirmada sin respuesta

Una escritura no se reintenta automáticamente. El adaptador devuelve `unacknowledged` cuando no hay respuesta de transporte, hay un error 5xx, otro resultado no definitivo, el lote no tiene exactamente una subrespuesta exitosa por operación o no devuelve el ETag de la primera operación: desde el cliente no se puede distinguir una escritura aplicada de una rechazada. Los 409/412 siguen siendo `conflict`; solo errores de validación, autenticación o ausencia claramente anteriores a la escritura se propagan sin tratarlos como aplicados. No se usa `getResponseForEntity` para adivinar filas cuando el servicio omite `RowKey` en el cuerpo del lote.

Antes de repetir, reconciliar en este orden:

1. Para una creación, consultar `inspectSlug` con el slug intentado. Si existe reserva, cargar ese UUID. Para una edición, cargar directamente el UUID con `inspect`.
2. Comparar el contenido y metadatos esperados —no solo la fecha—: para crear, borrador y slug; para guardar, borrador completo; para publicar, estado, copia, versión incrementada y slug; para archivar, estado.
3. Si el efecto exacto ya está visible, tomar el ETag devuelto por la lectura como nueva base y declarar la operación aplicada; no repetirla.
4. Si el agregado/reserva sigue ausente o conserva exactamente el estado previo, puede reenviarse una única vez la misma intención. En creación, el slug actúa como clave de deduplicación: si la primera escritura sí se aplicó, la reserva impedirá una segunda.
5. Si aparece otro contenido, propietario o ETag, hubo una mutación concurrente o una inconsistencia: no sobrescribir; recargar, reconciliar manualmente y escalar si la reserva y el agregado no concuerdan.

## Tabla y consistencia

Tabla propuesta `Invitations`, en la misma cuenta. Única `PartitionKey=invitations-v1` para que Azure pueda confirmar las dos filas de un lote **o ninguna**:

- `event:<uuid>`: metadatos escalares y dos propiedades independientes `draftJson` y `publishedJson`. Se valida el esquema al guardar y al deserializar. Máximo **60 KiB UTF-16 por snapshot** frente a los 64 KiB por propiedad de texto de Tables. Incluso con dos copias y metadatos se queda por debajo de 1 MiB por entidad; nunca incluir binarios/base64. Una versión no soportada se rechaza, no se interpreta como v1.
- `slug:<slug-canónico>`: reserva permanente e inmutable del UUID. Crear usa dos `create`; renombrar a un slug libre usa `Replace` con If-Match sobre el evento y `create` de la reserva en el mismo lote. Una carrera produce 409/412 sin sobrescribir al ganador ni dejar reservas huérfanas. El propietario puede volver a un slug propio. Ni archivar ni cambiar el slug lo liberan para otra persona: evita que enlaces históricos terminen en otro evento.
- Lectura privada por UUID: un point read. Resolución por slug: dos point reads en el primario, índice y agregado; se vuelve a comprobar el slug **publicado** y estado. Una reserva de borrador, antigua o archivada no es una redirección. Una tabla ausente es error operativo, no catálogo vacío; el adaptador nunca llama a `createTable`.
- No hace falta índice secundario para esos accesos. Un futuro listado privado puede paginar por rango de `RowKey` con prefijo `event:` y token de continuación, seleccionando solo columnas de resumen. Listados por cliente/fecha no están implementados. No escanear el catálogo en cada visita.

**Alternativas descartadas:** particionar por UUID mejora distribución, pero haría no atómicas la reserva global de slug y la publicación; hacer una consulta de unicidad previa sin inserción exclusiva falla bajo concurrencia. Una sola copia de contenido haría que guardar publicara cambios de inmediato. Git/JSON sigue siendo útil para demos estables, pero no para edición sin deploy. El coste de la partición única es un límite de throughput compartido y crecimiento de reservas históricas; medir antes de introducir particionado, historial de revisiones o nuevos índices.

## Permisos y frontera

`invitation_admin` es para operadores de PartyTime. En el futuro, proteger `/api/invitation-admin/*` en SWA con **ese** rol e invocar el repositorio con el request real. No registrar triggers bajo `admin/`. El repositorio comprueba ingreso administrado, `aad`, `authenticated` y `invitation_admin` antes de leer borradores o modificar storage. El principal Base64 no es una firma: solo es confiable dentro de la topología administrada donde SWA controla la cabecera y no existe acceso directo al backend. La bandera declarativa de servidor no prueba la procedencia de una petición. Nunca derivarla de `Host`, `Origin` ni de un header del cliente.

`rsvp_admin` solo conserva la administración RSVP de eventos asignados; `invitation_admin` no concede acceso a confirmaciones. La previsualización futura debe exigir los mismos permisos que editar, sin tokens públicos de borrador, con respuestas `no-store` y sin incluir datos privados en HTML inicial, telemetría ni caches. Asignar roles solo mediante un procedimiento administrativo aprobado; este PR no invita usuarios.

## Compatibilidad y futura resolución

1. Mantener prioridad de rutas del sitio, recursos estáticos, catálogo, `/invitaciones/demo/rose-gold`, `/invitaciones/prueba-rsvp`, `/admin/rsvp`, `/.auth/*` y `/api/*`. Nunca usar una reescritura global a Functions.
2. Conservar los slugs/UUID de archivos existentes, incluidos demos y borradores, y del catálogo RSVP. El manifiesto generado desde ambas colecciones evita una lista manual duplicada y falla el build si un JSON no tiene slug o repite slug/UUID. Los tests vuelven a descubrir los JSON y verifican la reserva efectiva. Dinámicos: segmento canónico minúsculo de hasta 80 caracteres, letras ASCII, números y guiones simples. Se excluyen también `/admin*` (regla SWA), `login`, `logout`, `images`, `assets` y el espacio multimedia. Al agregar una ruta o evento estático tras activar el gestor, contrastar también las reservas persistidas antes de desplegarlo; en conflicto, bloquear esa incorporación.
3. Solo para un slug libre del espacio estático, el resolver futuro consultará el snapshot publicado; ausente, archivado o borrador dará el mismo 404 sin revelar existencia. No hacer fallback de un slug estático privado a un evento dinámico. No hay migración de datos en este PR; un futuro traspaso del piloto exige una operación explícita que preserve UUID y ruta, nunca copiar bajo otro UUID.
4. El POST público y `/api/rsvp-admin/` siguen usando `api/src/eventCatalog.ts`. En otro PR proyectar al contrato `AuthorizedEvent` **desde el snapshot del servidor** (UUID, título, slug, estado y límites RSVP), no desde el navegador ni desde el borrador. Separar aceptación de nuevas respuestas de acceso administrativo para retención de eventos archivados. Las particiones RSVP seguirán usando el mismo UUID.
5. Permisos por evento futuros: asignación privada `(userId SWA, eventId)` con ETag, alta/revocación auditables y comprobación en lectura, CSV, baja y purga. Un índice por usuario permite enumerar su ámbito sin escanear invitados. Diseñar y comparar en lectura con la matriz actual antes de un cambio explícito de fuente de verdad; no sumar ambas listas automáticamente porque anularía revocaciones. Hoy sigue mandando `RSVP_ADMIN_EVENT_ACCESS_JSON`.

## Multimedia futura

Reutilizar `gallery.images[].src`, `music.src` y `seo.openGraphImage`. En dinámicos v1 se aceptan assets empaquetados bajo `/assets/invitations/` o referencias lógicas `/media/<eventId>/<assetId UUID>` del mismo evento; no nombres de blob introducidos por el cliente, `srcSet` libre, URLs con SAS ni claves. El UUID de evento se obtiene al crear el borrador y luego se pueden asociar sus medios. `/media/` **no** tiene handler en esta fase.

Propuesta: contenedor Blob privado en la cuenta existente, blobs inmutables por evento/activo. El futuro servicio comprobará propiedad, existencia, tamaño, tipo real y permisos al publicar; no bastará conocer un UUID. Para lectura pública resolver solo referencias incluidas en la revisión publicada activa. Servir desde backend o emitir SAS de **lectura de un único blob**, vida corta, sin listado ni escritura; aceptar/documentar la ventana residual de caché/SAS tras archivar antes de elegir. Previsualización requiere operador y entrega privada `no-store`. No compartir una credencial de lectura del contenedor, no registrar query strings y no persistir SAS en snapshots. No se implementan carga, firma ni entrega aquí.

## Operación, costes y próximos PR

**Hoy:** cero operaciones nuevas de Azure desde el sitio; sin recursos, variables, dependencias de pago ni cambio de plan. En una activación revisada se necesitaría la tabla ya creada manualmente; credencial solo servidor para operaciones de entidades/lotes en `Invitations` (reutilizar `AZURE_TABLES_CONNECTION_STRING` solo si su ámbito aprobado lo permite), nombre opcional propuesto `INVITATIONS_TABLE_NAME`, frontera `RSVP_INGRESS=managed-swa` verificada. Más adelante, contenedor privado y credencial/nombre de contenedor solo servidor; nunca `VITE_*`. No es una instrucción de configurar producción ahora.

Coste incremental futuro: capacidad y transacciones de Tables; p. ej., 100 eventos con dos snapshots al máximo son unos 12 MiB de contenido más índices y metadatos. Mil aperturas sin caché serían unas 2.000 lecturas de tabla; las ediciones suman lecturas y lotes pequeños. Para este volumen se espera un coste de tabla bajo, no una tarifa fija: comprobar región y precios antes de activar. En Blob, 100 eventos con 10 MB cada uno son ~1 GB almacenado; las descargas repetidas y la salida de red pueden dominar el coste. Revisar límites de transferencia, Functions y roles del plan Free; no se presupone SLA ni cambio de plan.

1. **Operaciones privadas:** probar aprovisionamiento autorizado fuera de producción, asignar `invitation_admin`, exponer únicamente operaciones privadas `invitation-admin/` y preview, con validación de entrada, ETags, mensajes 409/412 y logs sin contenido ni identidad. Usar paginación y definir política de auditoría/retención.
2. **Editor y publicación:** construir panel sobre esos contratos. Completar propiedad/validación/entrega de medios y límites antes de habilitarlos. Acordar semántica de revisiones históricas si el negocio necesita deshacer.
3. **Lectura pública y RSVP:** activar por separado el resolver de snapshots, comprobar colisiones y URLs existentes antes del rollout; luego integrar el catálogo autorizado y, en otro cambio revisado, las asignaciones. Rollback por PR volviendo al resolver estático; no borrar tablas de RSVP ni reciclar slugs.

### Verificación

`npm test`, `npm run test:api`, `npm run build`, `npm run build:api`. Los tests cubren los archivos existentes, permisos, publicación, reservas y carreras de ETags, tamaño UTF-16, adaptador SDK, DST y escritura sin confirmación. La generación del manifiesto queda ejercitada por los scripts de API; en una compilación de SWA debe ejecutarse desde el checkout completo, porque los JSON estáticos siguen siendo su única fuente. La prueba opcional `TEST_INVITATIONS_AZURITE=1` ejercita lotes reales en un emulador **solo loopback** en puerto 18772, cuenta ficticia `localinvites` con clave base64 de 32 bytes de valor 1 y tabla `Invitations` previamente preparada en el emulador. No usa secretos ni endpoints de producción.

**RSVP en producción:** se reportaron satisfactorios el uso funcional del panel, la exportación CSV y el bloqueo anónimo después del PR #6. Ello no demuestra los siguientes controles: denegación con sesión Entra sin rol; administrador sin asignación (lista vacía); aislamiento entre dos administradores/eventos en listado/CSV y alcance de eliminación y purga; ausencia de ingreso directo y tratamiento del principal por SWA. Mantenerlos **pendientes** hasta contar con evidencia adecuada; usar solo comprobaciones de lectura en producción y reservar las destructivas para datos ficticios en un entorno aprobado. No imprimir cookies, correos, UUID de usuario, nombres, respuestas, archivos CSV ni credenciales. Ver también `docs/rsvp.md`.
