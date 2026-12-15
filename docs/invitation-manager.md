# Gestor de invitaciones: arquitectura y API administrativa v1

Esta fase incorpora la **API privada** del gestor de invitaciones. Permite a operadores de PartyTime crear borradores, editarlos, publicar snapshots internos, archivarlos y previsualizar el borrador. **No** incorpora panel visual, resolución pública de invitaciones dinámicas, carga de fotografías o música, migración de invitaciones estáticas ni cambios en el RSVP.

Publicar en esta fase significa persistir un snapshot inmutable dentro del agregado privado. **No significa habilitar una URL pública dinámica.** Las invitaciones basadas en archivos JSON, la demo, el piloto RSVP, las URLs actuales y las rutas `/api/rsvp-admin/` siguen siendo la fuente operativa existente.

## Arquitectura

```text
Operador PartyTime
  -> Microsoft Entra + rol invitation_admin en Static Web Apps
  -> /api/invitation-admin/* (proxy administrado de SWA)
  -> Azure Functions Node.js 22 (api/)
  -> tabla Invitations en Azure Table Storage

Invitados/RSVP existente
  -> rutas públicas estáticas y /api/invitations/{eventId}/rsvp
  -> tablas Rsvps y RsvpRateLimits
```

Las dependencias del gestor se inicializan de forma diferida e independiente del RSVP. Importar o registrar las Functions del gestor no crea la tabla ni consulta Storage. Si la tabla `Invitations` no existe, los endpoints del gestor responden `503 storage_unavailable`, pero el registro del host y las rutas RSVP no quedan bloqueados.

El cargador Vite sigue leyendo los JSON de `src/data/invitations/{events,demos}`. Esos archivos son la única fuente de slugs/UUID estáticos: `api/scripts/generate-static-invitation-slugs.mjs` los recorre en `prebuild`, `pretest` y `pretypecheck` de la API y genera `api/src/invitations/staticSlugs.generated.ts` (ignorado por git). Functions compila ese artefacto sin depender de `import.meta.glob` ni leer el frontend en runtime. El workflow de SWA usa el checkout completo y ejecuta `npm ci && npm run build` en `api`; se verificó localmente que, partiendo sin el archivo generado, ese mismo comando lo regenera byte por byte igual. Si el proceso de build cambiara a copiar `api/` fuera del checkout completo, esta dependencia debe revisarse antes de desplegar.

## Modelo y ciclo de vida

| Nivel | Campos y responsabilidad |
| --- | --- |
| Identidad | `eventId`: UUID generado por el servidor al crear; no forma parte del contenido editable. Es también la futura clave RSVP. |
| Contenido v1 | `schemaVersion`, `slug`, `templateId`, `event` (tipo, título, protagonistas en `hostName`, fecha, hora, offset, sede y enlace), zona IANA canónica `timeZone`, `additionalLocations` opcionales. |
| Presentación | `theme`, `features`, `content`, `gallery`, `music`, `rsvp`, `seo` reutilizan el contrato existente. El parser proyecta los campos conocidos; no conserva JSON arbitrario del navegador. Una plantilla desconocida no es publicable. |
| Agregado privado | `draft`, último snapshot `published`, `state`, `publicationVersion`, `createdAt`, `updatedAt`, `publishedAt`, `publishedBy` (presente en publicaciones nuevas) y `updatedBy`. Fechas UTC del servidor y últimos `userId` SWA validados, nunca correo ni identidad recibida del formulario. ETag opaco fuera del contenido. No es un historial de auditoría. |

| Operación | Resultado |
| --- | --- |
| Crear | Nuevo UUID, `draft`, versión pública 0, sin copia pública. El borrador puede omitir hora/sede; requiere un contenido mínimo válido. |
| Guardar | Reemplazo completo del borrador. Si la invitación ya está publicada conserva su estado, versión, fecha y snapshot públicos anteriores. |
| Publicar o republicar | Revalida con las reglas de publicación, copia el borrador, incrementa versión y registra `publishedAt`/`publishedBy` en el mismo commit. No modifica el UUID ni habilita una URL pública dinámica. |
| Archivar | Desde borrador o publicada, deja de resolverse en una futura lectura pública. Estado terminal en v1; conserva las referencias privadas y la última publicación si existía. No borra confirmaciones RSVP ni el agregado. |

Toda edición, publicación o archivo exige el ETag exacto leído. No se acepta `*`. Ante conflicto se relee y se pide al operador reconciliar cambios; no reintentar a ciegas. `updatedBy` identifica la última mutación del agregado; no sustituye una auditoría histórica por versión.

### Tiempo local y DST

`timeZone` debe ser un nombre IANA canónico aceptado por ICU en la forma exacta devuelta por el runtime (`America/Montevideo`, no una variante con otra capitalización ni un alias). `time` y `utcOffset` son indivisibles: un borrador puede omitir ambos, pero no informar solo uno. La validación calcula el instante UTC, lo convierte nuevamente a campos numéricos de la zona y exige coincidencia exacta de fecha, hora, segundos cero y offset. Así se rechazan horarios que no existen al adelantar el reloj y offsets incorrectos. En un horario ambiguo al atrasar el reloj, el offset explícito es la política de desambiguación: solo se acepta si selecciona una ocurrencia real. Las reglas dependen de la base IANA/ICU del runtime Node aprobado.

## API administrativa

Todas las rutas están registradas con el prefijo `invitation-admin/`; no se usa el prefijo reservado `admin/`. Las siete Functions usan `authLevel: anonymous` porque la autenticación de entrada la realiza SWA; cada handler y el repositorio vuelven a exigir la frontera administrada, Microsoft Entra y `invitation_admin`.

| Operación | Cuerpo/cabeceras | Respuesta principal |
| --- | --- | --- |
| `GET /api/invitation-admin/invitations` | `limit` opcional 1–50 (predeterminado 20), `state=draft|published|archived`, `continuationToken` | `200 { items, continuationToken? }` |
| `GET /api/invitation-admin/invitations?slug=<slug>` | No combinable con otros parámetros | `200 { record, etag }` o `404`; uso reservado para reconciliación por slug |
| `POST /api/invitation-admin/invitations` | `Content-Type: application/json`; contenido editable completo | `201 { eventId, etag }` y cabecera `ETag` |
| `GET /api/invitation-admin/invitations/{id}` | UUID dinámico | `200 { record, etag }` y cabecera `ETag` |
| `PUT /api/invitation-admin/invitations/{id}` | `If-Match`; contenido editable completo, no patch | `200 { eventId, etag }` |
| `POST /api/invitation-admin/invitations/{id}/publish` | `If-Match`; sin cuerpo | `200 { eventId, etag }` |
| `POST /api/invitation-admin/invitations/{id}/archive` | `If-Match`; sin cuerpo | `200 { eventId, etag }` |
| `GET /api/invitation-admin/invitations/{id}/preview` | UUID dinámico | `200 { invitation }` con el borrador adaptado al futuro renderizador |

Todas las respuestas de la API administrativa llevan `Cache-Control: no-store`. La previsualización no crea rutas públicas, tokens temporales ni HTML embebido. Devuelve el borrador actual como `{ ...draft, eventId, status: "draft" }`; las fechas administrativas, ETag, operador y snapshot publicado no forman parte de esa proyección.

### Ejemplos

En los ejemplos se omiten las cookies/cabeceras de la sesión SWA por brevedad; ninguno puede ejecutarse con un principal fabricado fuera de la frontera administrada.

Listado:

```http
GET /api/invitation-admin/invitations?state=published&limit=20
```

```json
{
  "items": [
    {
      "eventId": "11111111-1111-4111-8111-111111111111",
      "title": "XV de ejemplo",
      "hostName": "Nombre ficticio",
      "eventType": "XV años",
      "templateId": "rose-gold",
      "slug": "xv-ejemplo",
      "date": "2027-12-18",
      "state": "published",
      "createdAt": "2026-12-15T00:00:00.000Z",
      "updatedAt": "2026-12-15T00:10:00.000Z",
      "publishedAt": "2026-12-15T00:05:00.000Z",
      "publicationVersion": 1,
      "pendingChanges": true
    }
  ],
  "continuationToken": "token-opaco-opcional"
}
```

`pendingChanges` indica que el borrador difiere del snapshot publicado. Es verdadero para un borrador nunca publicado y falso en registros archivados. El listado nunca incluye `draftJson`, `publishedJson`, galería, textos completos ni `updatedBy`.

Creación (cuerpo abreviado):

```http
POST /api/invitation-admin/invitations
Content-Type: application/json
```

```json
{
  "schemaVersion": 1,
  "slug": "xv-ejemplo",
  "templateId": "rose-gold",
  "timeZone": "America/Montevideo",
  "event": {
    "title": "XV de ejemplo",
    "hostName": "Nombre ficticio",
    "eventType": "XV años",
    "date": "2027-12-18",
    "time": "20:00",
    "utcOffset": "-03:00"
  },
  "features": {
    "opening": false,
    "music": false,
    "countdown": true,
    "eventDetails": true,
    "location": false,
    "gallery": false,
    "rsvp": false,
    "dressCode": false,
    "gifts": false,
    "accommodation": false,
    "transport": false,
    "collaborativePlaylist": false,
    "partyPic": false,
    "share": false
  }
}
```

```json
{
  "eventId": "11111111-1111-4111-8111-111111111111",
  "etag": "W/\"datetime'2026-12-15T00%3A10%3A00.0000000Z'\""
}
```

El cliente no puede enviar `eventId`, `status`, `state`, `createdAt`, `updatedAt`, `publishedAt`, `publishedBy`, `updatedBy`, `publicationVersion`, `published` ni campos administrativos desconocidos. El servidor genera el UUID y las fechas. El cuerpo HTTP no puede superar **96 KiB**; además cada snapshot validado queda limitado a **60 KiB UTF-16** para respetar el máximo de propiedad de Tables.

Detalle:

```json
{
  "record": {
    "eventId": "11111111-1111-4111-8111-111111111111",
    "state": "published",
    "draft": { "schemaVersion": 1, "slug": "xv-ejemplo" },
    "published": { "schemaVersion": 1, "slug": "xv-ejemplo" },
    "publicationVersion": 1,
    "createdAt": "2026-12-15T00:00:00.000Z",
    "updatedAt": "2026-12-15T00:10:00.000Z",
    "publishedAt": "2026-12-15T00:05:00.000Z",
    "publishedBy": "object-id-opaco-del-publicador",
    "updatedBy": "object-id-opaco-del-operador"
  },
  "etag": "W/\"datetime'2026-12-15T00%3A10%3A00.0000000Z'\""
}
```

Los fragmentos anteriores omiten la mayor parte del contenido por brevedad. El `etag` también viaja en la cabecera `ETag`; para mutar hay que copiarlo exactamente en `If-Match`.

Errores:

```json
{
  "error": {
    "code": "write_unacknowledged",
    "message": "Resultado incierto. Consulte el estado antes de repetir."
  }
}
```

| HTTP | Código de aplicación | Uso |
| --- | --- | --- |
| 400 | `invalid_request` | JSON, tipo de contenido, campos, UUID, slug, query, cursor o `If-Match` inválidos; contenido no apto para publicación. |
| 401 | `unauthorized` | Falta sesión administrada, proveedor Entra o rol `authenticated`. |
| 403 | `forbidden` | Falta `invitation_admin` o la frontera administrada no está habilitada/verificada. |
| 404 | `not_found` | UUID o slug inexistente. |
| 409 | `slug_conflict` | Slug/UUID ya reservado u otro conflicto de creación. |
| 409 | `archived` | Mutación sobre una invitación archivada. |
| 412 | `etag_mismatch` | El ETag no corresponde a la versión actual. |
| 413 | `payload_too_large` | El cuerpo supera el límite de la API. |
| 428 | `if_match_required` | Falta `If-Match` en guardado, publicación o archivo. |
| 503 | `storage_unavailable` | Configuración, tabla, servicio de almacenamiento o estado persistido no utilizable. |
| 503 | `write_unacknowledged` | No se puede saber si una escritura fue aplicada. Reconciliar antes de repetir. |

Las denegaciones que produce SWA antes de invocar la Function pueden ser HTML de plataforma, como ocurre con otras rutas protegidas. El contrato JSON anterior corresponde a respuestas emitidas por la API.

## Listado, paginación y límites de consulta

La entidad `event:<uuid>` guarda una proyección escalar de resumen junto al agregado. Cada escritura actualiza contenido y resumen en el mismo lote. El listado usa `$select` para solicitar únicamente `eventId`, `title`, `hostName`, `eventType`, `templateId`, `slug`, `date`, `state`, fechas, `publicationVersion` y `pendingChanges`; no transfiere los snapshots grandes. Cuando hay filas antiguas sin proyección, el adaptador hace a lo sumo un point read por fila de la página para calcular el resumen; **no backfill en GET**. Las escrituras nuevas ya llevan la proyección.

La consulta se limita a `PartitionKey='invitations-v1'` y al rango de `RowKey` `event:`; aplica el filtro de estado en el servidor de Tables y pide una sola página con `limit` máximo 50. El token devuelto por Tables se encapsula en un cursor opaco propio, base64url, ligado al filtro de estado. Un cursor de otro estado o malformado responde 400. El cliente debe tratarlo como opaco, no construirlo manualmente ni inferir posiciones.

Limitaciones explícitas del modelo v1:

- Azure Table Storage no tiene índices secundarios. Aunque el filtro y la proyección reducen bytes y páginas devueltas, el servicio puede recorrer internamente la partición. La partición única se eligió para hacer atómica la reserva de slug; no es una estrategia de catálogo masivo.
- El orden es el orden de `RowKey`, es decir UUID aleatorio, no fecha de creación ni fecha del evento. No hay `total`, búsqueda textual ni ordenamiento por fecha/título/estado múltiple.
- Una página puede venir corta o vacía con continuation token según el comportamiento del servicio; hay que seguir el token hasta que desaparezca, nunca hacer lecturas ilimitadas en una sola invocación.
- El fallback de filas antiguas está acotado por el tamaño de página, pero aumenta lecturas mientras existan. Si apareciera producción real con muchas filas antiguas, planificar una reparación offline revisada, no una escritura automática en cada lectura.
- No hay índice por cliente, fecha, título ni operador. Esos requisitos exigirían otro diseño y aprobación.

## Persistencia y consistencia

Tabla propuesta `Invitations`, en la misma cuenta. Única `PartitionKey=invitations-v1` para que Azure pueda confirmar las filas de un lote **o ninguna**:

- `event:<uuid>`: metadatos escalares, resumen desnormalizado y dos propiedades independientes `draftJson`/`publishedJson`. Se valida el esquema al guardar y al deserializar. Nunca incluir binarios/base64.
- `slug:<slug-canónico>`: reserva permanente e inmutable del UUID. Crear usa dos `create`; renombrar a un slug libre usa `Replace` condicional sobre el evento y `create` de la reserva en el mismo lote. Una carrera produce 409/412 sin sobrescribir al ganador ni dejar reservas huérfanas. Ni archivar ni cambiar el slug liberan la reserva para otro evento: evita que enlaces históricos terminen en otra celebración.
- Lectura privada por UUID: un point read. Consulta de reconciliación por slug: un point read de la reserva y otro del agregado. La futura resolución pública debe volver a comprobar slug publicado y estado; una reserva antigua, de borrador o archivada no es redirección.
- No se crean tablas automáticamente. Una tabla ausente es error operativo (`503 storage_unavailable`), no catálogo vacío.

**Alternativas descartadas:** particionar por UUID mejora distribución, pero haría no atómicas la reserva global de slug y la publicación; hacer una consulta de unicidad previa sin inserción exclusiva falla bajo concurrencia. Una sola copia de contenido haría que guardar publicara cambios de inmediato. Git/JSON sigue siendo útil para demos estables, pero no para edición sin deploy. El coste de la partición única es throughput compartido y crecimiento de reservas históricas; medir antes de introducir particionado, historial de revisiones o índices.

## Escritura confirmada sin respuesta

Una escritura no se reintenta automáticamente. El adaptador devuelve `write_unacknowledged` cuando no hay respuesta de transporte, hay un error 5xx, otro resultado no definitivo, el lote no tiene exactamente una subrespuesta exitosa por operación o no devuelve el ETag de la primera operación. Los 409/412 definitivos siguen siendo `slug_conflict`/`etag_mismatch`. No hay reintentos automáticos en el SDK ni en la aplicación.

Antes de repetir, reconciliar en este orden:

1. Para una creación, consultar `GET /api/invitation-admin/invitations?slug=<slug-intentado>` con un operador autorizado. Para una edición, publicación o archivo, consultar `GET /api/invitation-admin/invitations/{id}`.
2. Comparar el efecto completo esperado, no solo una fecha: para crear, UUID, borrador y slug; para guardar, borrador completo; para publicar, estado, snapshot, versión incrementada y slug; para archivar, estado terminal.
3. Si el efecto exacto ya está visible, tomar el `etag` de esa lectura como nueva base y declarar la operación aplicada; no repetirla.
4. Si el agregado/reserva sigue ausente o conserva exactamente el estado previo, puede reenviarse una única vez la misma intención. En creación, el slug actúa como clave de deduplicación: si la primera escritura sí se aplicó, la reserva impedirá una segunda. Un 409 posterior exige repetir la reconciliación, no sobrescribir.
5. Si aparece otro contenido, propietario o ETag, hubo mutación concurrente o inconsistencia: no sobrescribir; recargar, reconciliar manualmente y escalar si la reserva y el agregado no concuerdan.

## Seguridad y permisos

`invitation_admin` es exclusivo para operadores de PartyTime. `rsvp_admin` sigue limitado a confirmaciones de eventos asignados. Un usuario solo con `rsvp_admin` recibe 403 en el gestor; un usuario solo con `invitation_admin` no puede consultar el panel RSVP. Las futuras asignaciones por evento del gestor no reemplazan todavía `RSVP_ADMIN_EVENT_ACCESS_JSON`.

Controles obligatorios en cada endpoint:

1. Protección de ruta `/api/invitation-admin/*` en `staticwebapp.config.json` con `allowedRoles: ["invitation_admin"]`.
2. Dentro de la Function y nuevamente en el repositorio: frontera `managed-swa`, principal `aad`, rol `authenticated` y rol `invitation_admin`.
3. Validación antes de inicializar o tocar Storage. El handler solo registra el identificador fijo del evento, la operación y la categoría interna; no registra la excepción del SDK (ni siquiera su nombre), cabeceras, cuerpos ni identidades.
4. `Cache-Control: no-store`, CSP restrictiva y `nosniff` en respuestas JSON.

`x-ms-client-principal` es Base64, no una firma. La garantía de origen la da exclusivamente el ingreso administrado de SWA, que autentica e inyecta el principal; ni `Origin`, ni `Host`, ni una cabecera aportada por el cliente prueban procedencia. La variable `RSVP_INGRESS=managed-swa` se reutiliza como declaración de esa topología aunque su nombre sea histórico del RSVP. Habilitarla solo tras verificar que las Functions son administradas, sin entrada pública directa, y que SWA controla las cabeceras. En local se usa únicamente loopback con datos ficticios.

### Verificación de ingreso en Azure (pendiente en producción)

Antes de asignar el rol, un operador con acceso de lectura debe verificar **el entorno de producción**, no una vista previa. Conservar fecha, entorno, SHA desplegado y resultado de cada paso; no adjuntar identidades, cabeceras ni secretos.

1. En el recurso **Static Web App → APIs**, seleccionar producción y comprobar que la API es **administrada por SWA**, no una Function App vinculada ni otro backend externo. Contrastar con el despliegue del mismo SHA que empaquetó `api/`. El workflow por sí solo no describe el recurso activo.
2. Revisar en el inventario de Azure y la configuración de enrutamiento del entorno si otra Function App, gateway, proxy o dominio publica **ese mismo backend** sin pasar por SWA. Una API administrada se sirve por `/api` en el dominio SWA; no requiere una Function App del cliente con hostname público independiente. Si aparece un origen independiente, revisar en **Networking** de ese recurso su acceso público y restricciones efectivas. Si la topología es vinculada, hay una entrada alternativa o no hay permisos para descartar una, **no aprobar la frontera ni habilitar el gestor**. No cambiar recursos como parte de esta comprobación.
3. Corroborar por el dominio SWA con el mismo GET de listado (`?limit=1`): sin sesión y con una sesión solo `rsvp_admin` debe denegarse sin registros; tras la asignación aprobada, con operador `invitation_admin` debe llegar a la Function. Esto verifica los roles en esa entrada, **no** la ausencia de otra entrada. Ni un 404 de un hostname supuesto, ni `RSVP_INGRESS=managed-swa`, ni una prueba con Core Tools son evidencia de aislamiento en producción.

### Asignación del rol

Fuera del repositorio y mediante el procedimiento ya aprobado:

1. En Static Web Apps, abrir **Role management**.
2. Crear o editar una invitación/asignación para la cuenta Microsoft Entra del operador con el rol personalizado `invitation_admin` (solo letras, números y `_`).
3. No asignar `rsvp_admin` salvo que esa persona también deba administrar confirmaciones.
4. Verificar en `/.auth/me` que aparezcan `authenticated` e `invitation_admin`. No copiar ese cuerpo ni el `userId` al PR ni a los logs.

Este PR no invita usuarios ni cambia asignaciones.

## Compatibilidad y futura resolución

1. Se mantienen `/invitaciones/demo/rose-gold`, `/invitaciones/prueba-rsvp`, `/admin/rsvp`, `/.auth/*`, `/api/*` y los JSON existentes.
2. El manifiesto generado reserva slugs/UUID estáticos. Los slugs dinámicos son minúsculos, hasta 80 caracteres, ASCII alfanumérico con guiones simples, y excluyen rutas reservadas. Al agregar rutas o eventos estáticos después de activar el gestor, contrastar también las reservas persistidas antes de desplegarlos.
3. No hay resolver dinámico público en esta fase. Activarlo será otro PR: solo slugs libres del espacio estático, snapshot publicado vigente, y el mismo 404 para borrador/inexistente/archivado. No hacer fallback de un slug estático privado a un evento dinámico.
4. El POST público y `/api/rsvp-admin/` siguen usando `api/src/eventCatalog.ts`. La integración futura proyectará `AuthorizedEvent` desde el snapshot del servidor, no desde el navegador ni desde el borrador. Las confirmaciones existentes permanecen en las tablas RSVP bajo el mismo UUID.
5. La previsualización privada no altera la URL pública ni crea enlaces temporales.

## Multimedia futura

Se mantienen únicamente los contratos de referencia. En dinámicos v1 se aceptan assets empaquetados bajo `/assets/invitations/` o referencias lógicas `/media/<eventId>/<assetId UUID>` del mismo evento; no nombres de blob introducidos por el cliente, `srcSet` libre, URLs con SAS ni claves. `/media/` **no** tiene handler en esta fase.

Propuesta futura: contenedor Blob privado en la cuenta existente, blobs inmutables por evento/activo. El servicio comprobará propiedad, existencia, tamaño, tipo real y permisos al publicar. Para lectura pública se resolverán solo referencias incluidas en la revisión publicada activa. No se implementan carga, firma ni entrega aquí.

## Configuración de Azure

No se crearon recursos ni se modificaron variables de producción en este PR. Para activar la API después de un despliegue aprobado se requiere una operación de configuración revisada:

| Variable/recurso | Uso |
| --- | --- |
| `AZURE_TABLES_CONNECTION_STRING` | Reutilizar la credencial de servidor existente solo si su ámbito aprobado permite entidades y lotes transaccionales en `Invitations`. Nunca exponerla en `VITE_*` ni en el repo. |
| Tabla `Invitations` | Crearla manualmente por el procedimiento autorizado antes del uso. La API no la crea. |
| `INVITATIONS_TABLE_NAME` | Opcional; predeterminado `Invitations`. Debe ser un nombre válido de tabla. |
| `RSVP_INGRESS` | Debe ser `managed-swa` únicamente si la frontera administrada ya está verificada. |
| Rol `invitation_admin` | Asignación SWA/Entra para operadores. |

Si la tabla falta, el comportamiento esperado es `503 storage_unavailable` en invitation-admin y continuidad del RSVP. Si la credencial no tiene permiso sobre esa tabla, no ampliarla automáticamente: documentar y aprobar el cambio de credencial o alcance.

`api/local.settings.example.json` incluye `INVITATIONS_TABLE_NAME` solo como plantilla local. `api/local.settings.json` sigue ignorado por git.

## Diagnóstico de rechazos de solicitud

Cada respuesta 4xx atribuible al cliente emite un único evento `warning` `invitation_admin_request_rejected` por `context.warn`. Los errores 5xx conservan `invitation_admin_api_error` por `context.error`. El evento solo contiene campos enumerados; nunca URL, claves ni valores de query, cabeceras, cuerpos, identidades, errores originales ni datos de invitaciones.

- `operation`, `key` (clave interna de la tabla de fallos) y `reason` (motivo enumerado).
- `lookup` solo en la operación `list`: indica si se seleccionó la rama `?slug=`.
- `keyInUrl` solo en `query_unknown`: `true` si la clave rechazada también figura en la URL visible de la Function; `false` si apareció únicamente en el mapa de query que entrega el runtime administrado. Permite separar un parámetro enviado por el cliente de uno incorporado por el proxy de SWA.

Motivos de `reason`: `query_unknown`, `query_duplicate`, `limit_invalid`, `state_invalid`, `id_invalid`, `content_length_malformed`, `content_length_exceeded`, `content_type_invalid`, `body_unexpected`, `body_too_large`, `body_read_failed`, `body_json_invalid`, `body_schema_invalid`, `if_match_missing`, `etag_invalid`, `repository_invalid` (validación posterior a la frontera HTTP: slug, cursor o contenido almacenado) y `domain_<motivo>` para rechazos de dominio (`domain_not-found`, `domain_stale`, `domain_conflict`, etc.).

Para interpretar un `400 invalid_request` en producción: repetir el GET autorizado, cotejar hora UTC y leer `reason`. `query_unknown` con `keyInUrl:false` indica un parámetro agregado por la capa administrada; `content_length_malformed` indica una cabecera de longitud no numérica recibida por la Function; `repository_invalid` indica que la frontera HTTP pasó y falló una validación interna del repositorio o del cursor.

## Pruebas manuales posteriores al despliegue

Usar solo lectura siempre que sea posible. No adjuntar cookies, `/.auth/me`, userId, connection strings, cuerpos completos ni datos personales. Las respuestas negativas de SWA pueden ser HTML de plataforma; distinguirlas del JSON de la Function.

1. **Despliegue y registro.** Confirmar que el SHA de producción corresponde al commit aprobado y que el build compiló `api/dist/index.js`. En la evidencia de despliegue/inventario disponible, contrastar las siete rutas `invitation-admin/` y las seis rutas existentes RSVP/públicas. Un frontend accesible no demuestra que las Functions estén activas.
2. **Precondición de tabla.** Verificar por el procedimiento autorizado si `Invitations` existe y si la credencial tiene alcance. Si no existe, `GET /api/invitation-admin/invitations` con operador debe ser 503 JSON `storage_unavailable`; eso no es una regresión del RSVP.
3. **Negativos de seguridad.** Sin sesión, la ruta debe ser rechazada por SWA/API. Con una cuenta Entra que solo tenga `rsvp_admin`, cualquier endpoint del gestor debe denegarse sin datos. Con una cuenta sin rol, igual. Verificar que no se emite contenido de invitaciones.
4. **Operador autorizado.** Con `invitation_admin`, `GET /api/invitation-admin/invitations?limit=1` debe ser JSON, `Cache-Control: no-store` y una página acotada. Comprobar además un UUID inexistente (404) y una mutación sin `If-Match` (428) sin escribir. Ante un `400`, el `404` autorizado también sirve para confirmar que el evento `invitation_admin_request_rejected` llega a la telemetria: anotar hora UTC y cotejar el `reason` segun la seccion de diagnostico.
5. **Escritura de humo opcional.** Como no hay DELETE ni restauración en v1, no crear datos reales para probar. Solo si se aprueba explícitamente, usar un slug ficticio claramente descartable, ejecutar crear → detalle → preview → publicar → editar con ETag nuevo → verificar que el snapshot no cambió → archivar. Ese slug quedará reservado permanentemente aunque el registro quede archivado. Registrar fecha, resultado y UUID de prueba solo si está permitido. En caso contrario, dejar el ciclo de escritura validado por Azurite/Core Tools y no escribir en producción.
6. **Compatibilidad.** Comprobar que `/invitaciones/prueba-rsvp` y la demo siguen renderizando, que `/admin/rsvp` sigue exigiendo `rsvp_admin`, y que una slug dinámica de prueba **no** se resuelve públicamente como invitación. No enviar RSVP reales salvo bajo el procedimiento ya documentado en `docs/rsvp.md`.
7. **Errores.** Verificar que un cuerpo inválido no filtra trazas ni internals y que una escritura incierta, si ocurre, se reconcilia según la sección anterior. No provocar fallos de Azure en producción.

## Rollback

La API es aditiva y no migra datos existentes. El rollback preferido es un PR revisado que revierta este cambio y se despliegue desde `main`:

- Las invitaciones estáticas, URLs y RSVP no dependen de la tabla `Invitations` ni de estas rutas.
- Las filas y reservas de slug ya escritas quedan inertes porque no existe resolver público dinámico. No borrarlas como parte del rollback. Cualquier limpieza física requiere una operación de datos separada, inventariada y aprobada.
- No borrar tablas de RSVP ni reciclar slugs. Revocar asignaciones `invitation_admin` es innecesario para el rollback de código, aunque puede evaluarse como medida operativa separada si se necesita negar acceso antes del redeploy; ese cambio de Azure requiere aprobación explícita.
- Si se revierte después de haber creado datos, documentar qué slugs ficticios quedaron reservados para evitar reutilización indebida.

## Costos estimados

No hay servicios nuevos ni costos fijos adicionales. El coste incremental es capacidad y transacciones de Table Storage más ejecuciones HTTP de Functions por uso administrativo. Una aproximación orientativa:

- Detalle/reconciliación: 1–2 point reads.
- Creación: un lote transaccional de dos operaciones.
- Guardar/publicar/archivar: un point read más un lote condicional.
- Listado: una página acotada con columnas pequeñas; filas antiguas pueden sumar hasta `limit` point reads. No hay tráfico público dinámico en esta fase.

Cien invitaciones con dos snapshots cercanos al máximo ocuparían unos 12 MiB de contenido más metadatos e índices internos; el uso real esperado es menor. Azure Functions y Storage se tarifican por consumo/región/contrato. Static Web Apps Free no tiene SLA; revisar precios y límites antes de activar volumen. La funcionalidad Blob multimedia no está implementada y no genera costo en esta fase.

## Limitaciones y riesgos conocidos

- No hay panel visual, carga multimedia, URL pública dinámica, restauración de archivadas ni eliminación definitiva.
- Archivar es terminal en v1. Las reservas de slug son permanentes para evitar secuestro de enlaces históricos.
- No hay historial completo de auditoría; `updatedBy` es la última mutación del agregado y `publishedAt`/`publishedBy` solo describen la versión publicada vigente.
- No hay permisos por evento dentro del gestor: `invitation_admin` es global para operadores PartyTime.
- El listado es simple, sin ordenamiento semántico ni totales; el catálogo debe permanecer en escala administrativa mientras exista una única partición.
- Las respuestas 401/403 producidas por SWA antes de llegar a Functions pueden ser HTML y quedan fuera del contrato JSON.
- Azurite permite ejercitar transacciones y paginación locales, pero no prueba el comportamiento exacto, límites ni disponibilidad del servicio real de Azure.
- Las Functions administradas heredan las limitaciones ya documentadas para RSVP, incluida la ausencia de managed identity/Key Vault en esta topología.

## Verificación local

Comandos de referencia:

```bash
npm test
npm run test:api
npm run build
npm run build:api
# con Azurite loopback preparado en 127.0.0.1:18772:
cd api
TEST_INVITATIONS_AZURITE=1 npm test
```

Las pruebas cubren registro de las 13 Functions, protección SWA/backend, separación de roles, creación, listado/filtros/paginación, edición y concurrencia ETag, slugs duplicados, publicación independiente del borrador, archivo terminal, preview privada, límites de cuerpo, reconciliación de escrituras inciertas, serialización, ausencia de tabla, diagnóstico de rechazos sin datos de solicitud y compatibilidad RSVP. La integración manual con Core Tools se realiza únicamente en loopback con Azurite y datos ficticios. No usa secretos ni endpoints de producción.

**RSVP en producción:** se reportaron satisfactorios el uso funcional del panel, la exportación CSV y el bloqueo anónimo después del PR #6. Ello no demuestra los siguientes controles: denegación con sesión Entra sin rol; administrador sin asignación (lista vacía); aislamiento entre dos administradores/eventos en listado/CSV y alcance de eliminación y purga; ausencia de ingreso directo y tratamiento del principal por SWA. Mantenerlos **pendientes** hasta contar con evidencia adecuada; usar solo comprobaciones de lectura en producción y reservar las destructivas para datos ficticios en un entorno aprobado. Ver también `docs/rsvp.md`.

## Próximos PR

1. **Panel visual:** construir sobre estos contratos, con manejo de ETags, errores 409/412/503 y reconciliación visible. Definir política de auditoría/retención operativa.
2. **Medios y publicación completa:** propiedad, validación, carga y entrega de medios antes de habilitar referencias dinámicas.
3. **Lectura pública e integración RSVP:** resolver snapshots sin colisiones, activar gradualmente y solo después integrar catálogo/autorizaciones en cambios revisados.
