# Galerías de selección de PartyTime

El enlace que se comparte es `https://www.partytimeuy.com/eventos/<id>`. No hay catálogo público ni entrada en el menú. El nombre de un evento activo es visible antes de ingresar su código. La activación requiere una configuración deliberada: sin catálogo, el backend no ofrece eventos; abrir un PR no despliega ni genera previews.

## Cómo funciona

1. El publicador de GitHub Actions recorre el prefijo de originales por páginas de 500. Compara una huella de rutas, ETags y receta; si nada cambió, no lee las fotos ni las reprocesa. Si cambió el inventario, reutiliza los derivados existentes y procesa las novedades de una en una. La ejecución es manual y no requiere visitas al sitio. Si una primera carga muy grande supera el límite del runner, una ejecución posterior reanuda el inventario reutilizando los derivados ya escritos.
2. En `GalleryData`, partición `eventId`, una transacción crea `path:<hash>` y `number:<n>` y actualiza `counter` con ETag. Nunca se borran estas filas durante la operación normal ni durante la retención de solicitudes. Reemplazar el contenido de una misma ruta conserva su número; renombrarla crea otro. **No reutilizar el ID para otro evento ni intercambiar el conjunto de originales por otro.**
3. El derivado es WebP de calidad 78, autoorientado y sin metadatos originales. Cuando la opacidad configurada es positiva, lleva «PartyTime» semitransparente en los píxeles centrales; `watermarkOpacity: 0` genera previews limpias. Máximo 1000 px sin ampliar. El índice privado contiene la correspondencia número/ruta, en páginas de 48. `published` cambia de versión al terminar; una falla de conexión no publica un índice parcial. Una foto ilegible, mayor de 64 MiB o de más de 80 megapíxeles se omite. Los avisos del job incluyen la ruta del archivo omitido porque es necesaria para corregirlo; no incluyen códigos, formularios ni credenciales. Corregir/reemplazar el archivo para reintentar.
4. El workflow usa un grupo de concurrencia para no solapar jobs de Actions. Si alguien ejecuta publicadores fuera del workflow, la asignación de números sigue siendo transaccional y el puntero `published` se actualiza con ETag. Si dos ejecuciones producen exactamente la misma versión, una puede comprobar que ya quedó publicada y terminar sin duplicar trabajo. Si un inventario antiguo intenta confirmar después de uno más reciente, la confirmación falla como `PublicationSuperseded` y el índice nuevo no se reemplaza. En todos los casos de fallo permanece disponible la última versión completa.
5. La Function emite una cookie firmada de cuatro horas específica del evento, con nonce aleatorio por sesión. Solo después de verificarla entrega números, dimensiones y URLs de **una sola preview**, de lectura y con vencimiento de hasta 15 minutos, nunca posteriores a la sesión. No entrega URLs de originales, índices, rutas ni credenciales de cuenta. No abrir el contenedor de previews al público: los manifiestos también son privados.
6. Una selección se confirma en Table antes del correo. La cabecera `selection:<clave de idempotencia>` contiene contacto, formato de entrega elegido (`printed`, `digital` o `both`), referencia UUID, evento, instante UTC, cantidad, versión e información del envío. La partición `referencia` almacena `detail:00000000`, etc., con pares número/ruta divididos bajo el límite de 64 KiB por propiedad. `ready=true` indica que todos los bloques se almacenaron. No usar registros incompletos para atender pedidos.

## Preparar Azure (operador autorizado)

No hace falta una Function App separada, cola, timer ni base SQL. Reutilizar SWA con Functions HTTP Node 22 y, si procede, la cuenta Storage con Blob y Table del proyecto. **No se aprovisionan recursos ni se modifican permisos en el código.** Para practicar, usar Azurite.

1. Storage → **Containers**: elegir/crear el contenedor de originales y uno diferente para derivados, por ejemplo `gallery-previews`, con acceso anónimo **Private**. Preferir originales privados; no modificar el acceso de contenedores existentes que use el sitio. No se requiere CORS público para mostrar `<img>`. El backend y el runner deben tener conectividad de red a los recursos. Evaluar **soft delete de blobs** de 7 a 30 días para facilitar recuperación ante una limpieza equivocada de previews; las previews también pueden regenerarse desde originales.
2. Storage → **Tables**: preparar `GalleryData` y reutilizar `RsvpRateLimits` o preparar una tabla independiente. No usar `Rsvps`/`Invitations` para datos de galería. Guardar una copia recuperable de `GalleryData` antes de cualquier operación de mantenimiento: perder los contadores/mapeos rompe la numeración histórica. Table Storage no tiene restauración a un punto en el tiempo ni soft delete de entidades.
3. Si no existe correo adecuado y se autoriza el gasto: preparar **Email Communication Services**, elegir la geografía apropiada, aprovisionar un dominio administrado o verificar el propio con los registros DNS que indique Azure. En **Communication Services → Email → Domains**, conectar el dominio de la misma geografía. Comprobar la dirección de remitente habilitada y los límites de envío. Guardar la cadena de conexión de **Communication Services**, no la del Storage. No se cambia el correo del sitio ni se configura SMTP.
4. SWA → **Environment variables / Configuration**: cargar los valores de API indicados abajo para el entorno correcto. Ninguno lleva prefijo `VITE_`. Aplicar únicamente tras revisión. No adjuntar `.env`, cadenas, capturas de tablas o SAS al repositorio/PR.
5. GitHub → **Settings → Secrets and variables → Actions**: configurar los valores del publicador. Proteger `main` y limitar quién puede cambiar workflows, variables o secretos. Mantener `GALLERY_SYNC_ENABLED` apagado hasta tener aprobación; luego ponerlo en `true`. El job solo se ejecuta desde `main` mediante **Actions → Publicar galerias → Run workflow**; no hay ejecución programada. No corre en PR/forks con credenciales productivas. Un job con error deja la última publicación completa disponible.

### Variables

| Variable | Dónde | Valor o función |
|---|---|---|
| `GALLERY_EVENTS_JSON` | SWA y Actions (variable) | Mismo array JSON de metadatos, **sin códigos ni SAS**. Por defecto `[]`. No retirar la entrada mientras deban atenderse selecciones históricas de ese evento. |
| `GALLERY_CODE_<EVENTO>` | Solo SWA, secreto | Código aleatorio no reutilizado; el catálogo referencia el nombre de esta variable. Rotarlo invalida cookies anteriores. Debe tener entropía suficiente porque el rate limiting no sustituye un código fuerte. |
| `GALLERY_SESSION_SECRET` | Solo SWA, secreto | Al menos 32 caracteres de alta entropía, generado fuera del repositorio; rotarlo revoca todas las sesiones. También deriva buckets de rate limiting sin exponer IP ni cookies en Table. |
| `GALLERY_ORIGIN` | Solo SWA | Origen exacto del sitio sin `/` final, por ejemplo `https://www.partytimeuy.com`. Para localhost usar el origen SWA local. Usar un dominio canónico para los POST. |
| `AZURE_TABLES_CONNECTION_STRING` | SWA y estaciones operativas | Conexión Table existente; lectura/escritura de solicitudes, lectura de `published` y contadores de intentos. No requiere permisos para crear tablas en tiempo de ejecución. |
| `GALLERY_TABLE_CONNECTION` | Actions, secreto | Conexión Table del publicador, inyectada como `AZURE_TABLES_CONNECTION_STRING`; limitar a la tabla de galería si es posible. |
| `GALLERY_TABLE_NAME` | API, publicador y herramientas | `GalleryData` por defecto. |
| `GALLERY_RATE_TABLE_NAME` | SWA y herramientas | `RsvpRateLimits` por defecto; particiones `gallery:<id>` separadas de RSVP. |
| `GALLERY_TRUST_SWA_IP` | SWA | Por defecto ausente/falso: **no** se confía en `X-Forwarded-For`. Habilitar `true` solo tras la verificación de ingreso descrita abajo y con `RSVP_INGRESS=managed-swa`. |
| `GALLERY_BLOB_CONNECTION_STRING` | API/publicador, secreto | Conexión a la cuenta de previews. La API necesita clave compartida para firmar SAS por blob; no darle la conexión de originales si se usan cuentas distintas. El publicador necesita escribir objetos y comprobar la privacidad del contenedor. |
| `GALLERY_PREVIEW_CONTAINER` | API/publicador | Nombre del contenedor privado, no URL. |
| `GALLERY_SOURCE_CONNECTION_STRING` | Solo Actions, secreto | Permisos de lectura/listado para los originales. Puede omitirse si el contenedor admite **listar** anónimamente. Con credencial se admite una cuenta de origen por ejecución. Nunca agregar tokens a `containerUrl`. |
| `GALLERY_EMAIL_CONNECTION_STRING`, `GALLERY_EMAIL_SENDER` | Solo SWA y estación de reconciliación; la conexión es secreta | Credencial ACS y remitente verificado. El destinatario fijo del backend es `manuocampo1986@gmail.com`. |
| `GALLERY_SELECTION_RETENTION_DAYS` | Estación operativa | Propuesta inicial: 395 días. Puede sobreescribirse con `--days` al ejecutar retención. No activa borrado automático. |
| `GALLERY_PREVIEW_RETENTION_DAYS` | Estación operativa | Propuesta inicial: 30 días para previews no referenciadas por la publicación actual. Puede sobreescribirse con `--days`. No activa borrado automático. |
| `GALLERY_RESTORE_TABLE_NAME` | Solo restauración manual | Nombre explícito de la tabla destino de una restauración. Sin esta variable y `--confirm-restore`, el script no modifica Table Storage. |
| `GALLERY_SYNC_ENABLED` | Actions (variable) | `true` habilita el trabajo; desactivarlo detiene futuras publicaciones, no el acceso a lo ya publicado. Mantenerlo ausente/falso hasta completar la configuración productiva. |

Una clave de cuenta de Storage tiene más permisos que los estrictamente necesarios. Para limitar el alcance, usar cuentas separadas cuando corresponda y credenciales restringidas en el publicador; no pasarle secretos de sesión/códigos/ACS. En una evolución sin claves compartidas, sustituir la firma de previews por SAS de delegación con identidad administrada.

## Agregar un evento y cargar fotos

### Desde GitHub Actions (solo manual)

1. Subir las fotos a un contenedor **privado** en la cuenta de originales ya configurada. Elegir un ID nunca usado.
2. En la SWA de producción, guardar el código en `GALLERY_CODE_<ID>` (ID en mayúsculas, guiones convertidos en `_`; por ejemplo `fiesta-2027` → `GALLERY_CODE_FIESTA_2027`). **No escribir el código, credenciales ni SAS en el formulario de Actions.**
3. En **Actions → Crear evento de galería → Run workflow → main**, indicar ID, nombre visible y nombre del contenedor. La carpeta (con `/` final) y la fecha son opcionales. La opacidad por defecto es `0.45`; `0` publica sin marca de agua.
4. Esperar el resultado antes de compartir `https://www.partytimeuy.com/eventos/<id>`. El workflow registra la entrada en Actions, publica **solo ese evento** y agrega la entrada activa a SWA únicamente si hay fotos en el índice publicado. No cambia los demás eventos ni activa una sincronización automática.

Si la publicación falla, SWA no habilita el evento. Corregir la causa y repetir con los mismos datos: se reutilizan el registro de Actions y las previews. Si el contenedor/prefijo se ingresó mal y ya quedó registrado, revisar el catálogo y cualquier numeración asignada antes de elegir otro ID; el alta no sobrescribe eventos. Para actualizar las fotos de un evento existente, usar **Publicar galerias**, no el alta. Ambos workflows comparten el grupo de concurrencia; no editar los catálogos a mano durante un alta.

**Configuración única para el alta:** crear el environment de GitHub `gallery-admin`, restringirlo a `main` y limitar quién puede ejecutar/aprobar el alta. Además de las variables y secretos del publicador (incluido `GALLERY_SYNC_ENABLED=true`), configurar allí:

| Nombre | Configuración |
|---|---|
| `GALLERY_SWA_NAME`, `GALLERY_SWA_RESOURCE_GROUP` | Variables: nombre de la SWA de producción y su grupo. |
| `GALLERY_AZURE_CLIENT_ID`, `GALLERY_AZURE_TENANT_ID`, `GALLERY_AZURE_SUBSCRIPTION_ID` | Variables para `azure/login` con OIDC. Vincular la identidad federada al sujeto `repo:<owner>/<repo>:environment:gallery-admin`, audiencia `api://AzureADTokenExchange`. Limitar los permisos a consultar y actualizar app settings en **esa SWA**. Esta identidad puede acceder a sus secretos; no usar una asignación a toda la suscripción. |
| `GALLERY_VARIABLES_TOKEN` | Secreto: token de GitHub de acceso limitado a este repositorio con **Variables: read and write**, para leer y actualizar la variable de repositorio `GALLERY_EVENTS_JSON`. El token normal del workflow no otorga ese permiso. |

Ambos catálogos `GALLERY_EVENTS_JSON` deben existir y ser válidos (usar `[]` al iniciar un sitio vacío). El workflow lee cada uno por separado para conservar sus entradas y estados. No requiere crear contenedores, tablas ni un nuevo servicio.

### Configuración directa (alternativa)

1. Elegir un id nuevo (minúsculas ASCII, números, guiones). Guardar un código aleatorio en una variable de SWA. No utilizar datos de clientes en nombres de recursos.
2. Añadir al array `GALLERY_EVENTS_JSON` de ambos entornos un objeto como el siguiente. Reemplazar los ejemplos; `date` puede omitirse y `prefix: ""` abarca el contenedor. Usar `watermarkOpacity: 0` para prescindir de la marca de agua; los valores visibles se admiten entre 0.15 y 0.85.

   ```json
   [{"id":"sofia-15","name":"Cumpleaños de Sofía","date":"2026-12-12","active":false,"codeEnv":"GALLERY_CODE_SOFIA15","containerUrl":"https://CUENTA.blob.core.windows.net/originales","prefix":"sofia-15/","watermarkOpacity":0.45}]
   ```

3. Cargar JPEG/JPG, PNG o WebP en el prefijo exacto usando Portal/Storage Explorer. No subir un índice ni renombrar archivos después de entregar números. Activar la entrada en Actions y disparar manualmente el workflow. Comprobar job exitoso y fila `published` para el evento. Entonces activar en SWA y compartir enlace y código por el canal elegido.
4. Para añadir/quitar fotos, modificar los blobs de origen y ejecutar manualmente el workflow; no se publican automáticamente. Para variar la marca, cambiar la opacidad y sincronizar. No borrar previews o manifiestos en uso; si se pierden por accidente restaurar una copia y verificar consistencia antes de abrir el evento. Para cerrar acceso, `active:false` en SWA **y** Actions.

## API, rate limiting y recuperación de correo

Todas las rutas están bajo `/api/galleries/{eventId}` y responden JSON no cacheable. `GET` en la raíz entrega solo nombre, fecha y estado de sesión; `POST /session` recibe `{code}`. `GET /photos?page=0` y `POST /photos/resolve` (`numbers`, hasta 48 por página) exigen cookie; `POST /selections` recibe `first,last,email,phone,deliveryFormat,numbers` y cabecera UUID `Idempotency-Key`. `deliveryFormat` es obligatorio para solicitudes nuevas y admite `printed` (impresas), `digital` (digitales) o `both` (ambos formatos); las cabeceras históricas sin esa propiedad se conservan y los reenvíos las identifican como `No especificado`. Sin listado de eventos ni endpoint público de solicitudes. Origen exacto y JSON obligatorios para POST. El límite de 2 MiB por cuerpo de selección es técnico, no una cuota comercial.

Las herramientas `api/scripts/*.mjs` importan la API compilada: ejecutar primero `npm --prefix api ci` y `npm --prefix api run build` en la estación operativa. Cargar las variables de entorno en esa terminal; no copiar secretos a archivos del repositorio.

### Rate limiting

Los contadores son por minuto y se almacenan con HMAC, no con IP ni cookies en claro:

- `info`: 600 por evento.
- `session`: 120 por evento más, si la IP de SWA está verificada, 10 por IP. El cupo compartido de evento es deliberadamente menos restrictivo que el anterior cupo global porque la configuración segura por defecto no confía en cabeceras manipulables.
- `photos` y `photos/resolve`: 240 por sesión firmada.
- `selections`: 20 por sesión firmada.

Como las cookies de sesión incluyen nonce aleatorio, los visitantes autenticados no comparten un bucket restrictivo aunque la IP no pueda verificarse. Las actualizaciones concurrentes de Table reintentan con ETag y espera exponencial breve para evitar 429 espurios. NAT puede agrupar clientes cuando se habilita el cupo por IP. Esto no es protección DDoS ni sustituye WAF; es control de abuso de bajo costo.

`X-Forwarded-For` en SWA puede tener formato `<cliente:puerto>, <salto-azure:puerto>`. El código usa la **primera** entrada solo cuando hay una cadena no ambigua de una o dos posiciones, quita un puerto IPv4 o IPv6 entre corchetes y rechaza cadenas más largas o inválidas. No usar el último salto: puede ser infraestructura de Azure. Antes de `GALLERY_TRUST_SWA_IP=true`, comprobar en el entorno real que:

1. La API es administrada por SWA y no tiene entrada pública directa; `RSVP_INGRESS=managed-swa` ya fue aprobado según `docs/rsvp.md`.
2. Sin enviar `X-Forwarded-For` manualmente, dos clientes conocidos producen como primera entrada su propia IP, no la del proxy ni una interna.
3. Un `X-Forwarded-For` inventado por el cliente no queda como primera entrada aceptada (la cadena resultante debe rechazarse o ser normalizada por SWA).
4. No se registran IP ni cabeceras completas en logs.

Si cambia el ingreso/proxy, desactivar la variable y repetir la verificación.

### Estados de correo y monitoreo

La solicitud queda durable antes del primer intento de correo. El primer envío usa `operationId = referencia`; un reenvío manual usa un UUID nuevo. El `operationId` sirve para correlacionar y reconciliar la operación en ACS; **no convierte una nueva invocación HTTP al proveedor en idempotente**, por eso los estados inciertos nunca se reenvían automáticamente. Solo un proceso puede reclamar `sending` por ETag. El resultado terminal se escribe de forma condicional para que una recuperación operativa no sea sobrescrita por una Function que terminó tarde.

- `pending`: solicitud lista pero no reclamada para correo. El reintento del mismo cliente/clave recupera la referencia y puede reclamar el envío.
- `sending`: único proceso autorizado por ETag; `operationId` quedó persistido, pero la Function pudo interrumpirse antes, durante o después de invocar ACS.
- `accepted`: ACS informó `Succeeded`, **no** prueba recepción en bandeja.
- `failed`: rechazo terminal confirmado o falta de configuración detectada antes de invocar el proveedor. Es el único estado elegible para reenvío manual.
- `uncertain`: timeout, transporte o fallo de polling después de una invocación posible. **Nunca reenviar automáticamente ni por reintento HTTP.**

No se agrega Event Grid ni otra infraestructura de entrega en esta versión. Si PartyTime necesita evidencia de entrega/rebote más allá del resultado terminal de la operación, configurar diagnósticos de ACS/Azure Monitor o Event Grid como una decisión operativa separada y revisar retención de esos registros.

Para identificar casos sin exponer datos personales en la salida, compilar API, cargar las variables en una estación autorizada y ejecutar:

```bash
node api/scripts/list-gallery-email.mjs <eventId>
```

Cada línea JSON incluye evento, clave de idempotencia, referencia, fecha UTC, cantidad, `ready`, estado, `operationId`, `errorCode` e intentos. No incluye nombre, correo, celular ni rutas. Para revisar el contenido completo, usar Table Explorer con acceso autorizado: cabecera en partición `eventId`, detalles en partición `reference`. Consultas OData útiles en Table Explorer/az CLI, sustituyendo `<estado>` por `pending`, `sending`, `failed` o `uncertain`:

```text
PartitionKey eq '<eventId>' and RowKey ge 'selection:' and RowKey lt 'selection;' and mail eq '<estado>'
PartitionKey eq '<referencia-de-la-solicitud>'
```

La primera consulta devuelve cabeceras y contiene datos personales; la segunda devuelve los bloques `detail:` con la correspondencia número/ruta. No copiar los resultados a tickets, capturas ni canales no autorizados.

Para `uncertain`/`sending`:

```bash
node api/scripts/reconcile-gallery-email.mjs <eventId> <clave-de-idempotencia>
```

El script consulta el `operationId` actual con **GET**, nunca invoca el endpoint de envío y actualiza un resultado terminal con ETag. Si ACS sigue `Running`/`NotStarted`, no cambia el estado. Un `404` aislado **no prueba** que el correo no se haya aceptado: puede deberse a propagación, retención o inconsistencia del proveedor. Solo si el operador repitió la consulta tras la propagación indicada por el proveedor y verificó en registros autorizados de ACS/Azure Monitor/Event Grid que la operación nunca fue aceptada, puede marcarla explícitamente como fallo confirmado:

```bash
node api/scripts/reconcile-gallery-email.mjs <eventId> <clave-de-idempotencia> --confirm-not-submitted
```

Eso **no envía correo**; solo permite evaluar luego un reenvío. Si el GET no es concluyente, atender la solicitud guardada manualmente y no reenviar.

Para un `failed` confirmado, tras corregir dominio/remitente/cuota/configuración:

```bash
node api/scripts/resend-gallery-email.mjs <eventId> <clave-de-idempotencia> --confirm-resend
```

El script reconstruye el mensaje desde los detalles durables, exige que la cantidad coincida, reclama la fila con ETag, usa un `operationId` UUID nuevo y registra el resultado condicionalmente. Si dos operadores lo ejecutan a la vez, solo uno puede invocar el proveedor. Si termina `uncertain` o informa que el registro no quedó actualizado, reconciliar ese nuevo `operationId`; no ejecutar otro reenvío por las dudas. No hay reenvío automático ni timer. Las fotos no se adjuntan. El tamaño máximo de mensaje del proveedor también aplica a listas de rutas muy grandes: el pedido sigue íntegro en Tables.

## Retención, respaldo y recuperación

### Política propuesta

Propuesta inicial configurable: conservar datos personales de selecciones durante **395 días**, alineado con RSVP, salvo que PartyTime defina un plazo menor por privacidad o uno mayor por necesidad comercial. Las previews huérfanas se proponen durante **30 días** antes de eliminarlas. Estos valores no activan borrado automático; son usados por herramientas manuales y pueden cambiarse por entorno o por ejecución.

Antes de eliminar datos personales, obtener autorización operativa y una copia de respaldo verificable. Ejecutar primero una simulación (solo conteos, sin datos personales):

```bash
node api/scripts/gallery-retention.mjs [eventId] --days=395
```

Si el conteo es el esperado y hay respaldo:

```bash
node api/scripts/gallery-retention.mjs [eventId] --days=395 --confirm-delete
```

Sin `eventId` se recorren los eventos del catálogo configurado; con `eventId` puede limpiarse uno aunque ya no esté en el catálogo. La herramienta elimina cabeceras `selection:` vencidas y primero sus particiones de detalle, por lo que una interrupción puede reanudarse ejecutándola otra vez. También elimina filas `expiresAt` vencidas únicamente en particiones `gallery:<eventId>` de la tabla de rate limits. **Nunca elimina `counter`, `path:`, `number:`, `published`, mappings históricos ni filas RSVP.** Si informa errores, no asumir que el pedido quedó completo: revisar y repetir.

### Respaldo de `GalleryData`

Table Storage no ofrece restauración a un punto en el tiempo ni una instantánea transaccional de la tabla. El procedimiento de bajo costo es exportar la tabla a JSONL con las herramientas incluidas. Hacerlo como mínimo: después de publicar por primera vez un evento, antes de una limpieza de retención, antes de cambiar recetas/configuración que afecten mappings y antes de mantenimiento de la cuenta. Preferir una ventana con el publicador detenido y el evento cerrado; si hubo escrituras concurrentes, el respaldo sigue siendo útil como evidencia pero no debe tratarse como un corte exacto sin la verificación de recuperación. El archivo contiene datos personales: guardarlo cifrado, en una ubicación privada autorizada, con el mismo o menor plazo de retención y controlar quién puede leerlo. No adjuntarlo al repositorio ni enviarlo por canales no autorizados.

```bash
npm --prefix api run build
node api/scripts/export-gallery-data.mjs <ruta-local/gallerydata-YYYYMMDD-HHMM.jsonl>
```

El script no sobrescribe un archivo existente e imprime solo la cantidad de entidades. El formato conserva `partitionKey`, `rowKey` y propiedades escalares usadas por el esquema actual (cadenas, números y booleanos). Si una evolución agrega binarios, enteros de 64 bits u otros tipos EDM, revisar la herramienta antes de depender de ella. Este respaldo **no copia originales ni previews**: los originales requieren la custodia/respaldo que PartyTime acuerde aparte; las previews pueden regenerarse mientras los originales y mappings sigan disponibles.

### Recuperación de `GalleryData`

Restaurar primero en una tabla vacía de verificación, nunca como paso inicial sobre la tabla productiva:

1. Crear manualmente una tabla temporal, por ejemplo `GalleryDataRestore`, en la cuenta autorizada.
2. Configurar `AZURE_TABLES_CONNECTION_STRING` y, de forma explícita, `GALLERY_RESTORE_TABLE_NAME=GalleryDataRestore`.
3. Ejecutar:

   ```bash
   node api/scripts/restore-gallery-data.mjs <ruta-local/gallerydata-YYYYMMDD-HHMM.jsonl> --confirm-restore
   ```

   En PowerShell la variable se define antes con `$env:GALLERY_RESTORE_TABLE_NAME='GalleryDataRestore'`.

4. Verificar cantidades, `counter`, muestras `path:`/`number:`, fila `published` y solicitudes recientes. Comparar el máximo número con los números usados en correos/pedidos antes de reabrir el evento. Comprobar además que el índice/páginas del puntero restaurado existan y que las previews referenciadas estén disponibles; si faltan y los originales/mappings están íntegros, ejecutar el publicador autorizado para regenerarlas antes de abrir la galería.
5. Aplicar nuevamente la política de retención vigente sobre la tabla restaurada antes de usarla (por ejemplo con `GALLERY_TABLE_NAME=GalleryDataRestore` solo en esa terminal operativa): un respaldo antiguo puede contener datos personales que ya debían expirar.
6. La restauración usa upsert `Replace` y **no borra filas ausentes del respaldo**. Por eso una recuperación a punto en el tiempo debe hacerse en una tabla vacía. Solo después de verificar, un operador autorizado puede decidir apuntar `GALLERY_TABLE_NAME` a la tabla restaurada o copiar selectivamente filas, como cambio de infraestructura separado y documentado.

Si se pierden mappings sin respaldo, no reutilizar ese `eventId` ni dejar que el publicador renumere como si fuera un evento nuevo: mantenerlo cerrado y reconstruir manualmente con evidencia externa antes de cualquier reapertura.

### Limpieza de previews históricas

Los originales no se tocan. Las previews son regenerables, pero ocupan la mayor parte del crecimiento. La limpieza manual conserva todas las referenciadas por la publicación actual y solo candidata blobs bajo `<eventId>/preview/` que no estén referenciados y cuya última modificación supere el plazo. No elimina índices ni páginas JSON, que son pequeños y ayudan a auditoría.

Simulación:

```bash
node tools/gallery-sync/cleanup-previews.mjs <eventId> --days=30
```

Eliminación explícita:

```bash
node tools/gallery-sync/cleanup-previews.mjs <eventId> --days=30 --confirm-delete
```

No ejecutarla mientras un publicador/manual/workflow pueda estar escribiendo ese evento: una ejecución en curso puede referenciar previews que todavía no fueron confirmadas en `published`. En Actions, la concurrencia del workflow solo protege jobs dentro del workflow, no ejecuciones locales simultáneas. Preferir soft delete de blobs y verificar una simulación antes del borrado. Las solicitudes ya registradas no dependen de previews históricas porque guardan número/ruta originales.

## Pruebas sin infraestructura productiva

Usar Node 22 actualizado (o 24), desde la raíz:

```bash
npm ci
npm --prefix api ci
npm --prefix tools/gallery-sync ci
npm test && npm run build
npm run test:api && npm run build:api
node tools/gallery-sync/node_modules/playwright/cli.js install chromium --only-shell
GALLERY_LARGE_TEST=true npm --prefix tools/gallery-sync test
```

En PowerShell: `$env:GALLERY_LARGE_TEST='true'; npm --prefix tools/gallery-sync test`. La suite levanta Azurite aislado en memoria, crea únicamente recursos ficticios en localhost y nunca usa una credencial de ACS real. Comprueba 1001 originales, paginación, race de numeración, publicadores concurrentes, protección de inventario antiguo, fallo antes de confirmar puntero, estabilidad tras bajas/altas, watermark, cookie, rate limiting concurrente por IP verificada, persistencia, reintento con correo no disponible, reenvío manual único, retención y respaldo/restauración. Chromium verifica el layout móvil y escritorio en el build Vite con respuestas HTTP simuladas, incluyendo recarga, pérdida de respuesta y limpieza tras el recibo. Vitest cubre el contrato de ACS, errores de submit/polling, formato de respaldo y mantiene las suites existentes.

Para prueba manual: iniciar Azurite, crear contenedores/tablas locales, usar `UseDevelopmentStorage=true`, configurar eventos ficticios y secretos locales en `api/local.settings.json` (ignorado). Exportar las variables del publicador en esa terminal, `npm --prefix tools/gallery-sync run sync`. Con API compilada, iniciar `func start` en `api/` y `swa start dist --swa-config-location public --api-devserver-url http://localhost:7071` en la raíz. Abrir directamente la ruta a través de SWA, recargar, revisar `X-Robots-Tag`, probar acceso incorrecto/correcto y comparar RSVP. Usar `localhost` o HTTPS para cookies Secure. En un entorno autorizado posterior, probar **un** envío real (confirmar destinatario y Reply-To), verificar bandeja, referencia en Tables y ausencia de doble envío; la suite no sustituye esta comprobación.

## Costos y límites

Ejemplo de dimensionamiento, **no cotización**: 1000 previews de 120 KB son ~0.12 GB por versión completa; 50 visitas completas transfieren ~6 GB más los índices. Cada ejecución manual sin cambios lista el inventario de origen y comprueba permisos/puntero. La primera carga requiere 1000 lecturas de originales, 1000 escrituras de preview y 1000 transacciones de numeración. Los reemplazos conservan derivados/versiones previas hasta la limpieza manual: presupuestar su crecimiento. Con 100 selecciones se facturan hasta 100 envíos de ACS más el volumen de texto; reenvíos manuales adicionales solo ocurren tras fallos confirmados. Backup/restauración y retención agregan operaciones de Table proporcionales a filas leídas/escritas/eliminadas, generalmente menores que el costo de blobs/egreso.

Calcular con las tarifas vigentes de la región: `GB-mes × tarifa Hot LRS + operaciones por clase + egreso facturable + emails y MB ACS + minutos Actions por encima de franquicia`. Como ejemplo puramente ilustrativo, a USD 0.02/GB-mes, 0.09/GB de egreso y 0.00025/email, las tres partidas del escenario serían ~USD 0.0024, 0.54 y 0.025 respectivamente, **antes** de transacciones, franquicias, minutos y tributos. Si cada ejecución consume dos minutos de runner, el costo de Actions solo ocurre cuando alguien la dispara; en repos privados conviene presupuestar esas ejecuciones. Revisar [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/) y [facturación de Actions](https://docs.github.com/billing/concepts/product-billing/github-actions). No se contrata nada desde el PR.

La publicación no es en tiempo real: requiere ejecutar manualmente el workflow y supervisar el run. La sesión no protege **originales públicos** que alguien pueda obtener por su URL. Usar originales privados; una preview firmada ya emitida puede compartirse durante su breve vigencia y una ya descargada puede copiarse. Ni la marca ni bloquear clic derecho impiden capturas. `noindex` es una instrucción a buscadores, no autenticación. La cuota compartida de acceso no evita abuso distribuido; para volúmenes o amenazas mayores evaluar WAF/Front Door como decisión de costo separada.

## Mapa de cambios

- `src/App.tsx`, `src/invitations/reservedPaths.ts`, `api/src/invitations/names.ts`, `public/staticwebapp.config.json`: ruta privada de selección, namespace reservado, rewrite y noindex.
- `src/gallery/{EventGallery,ConfirmationForm,PhotoGrid}.tsx`, `src/gallery/client.ts`, `src/styles/event-gallery.css`: UI, persistencia local y cliente HTTP.
- `api/src/gallery/{config,storage,routes,validation,selections,email,mailRecovery,retention,backup}.ts`, `api/src/clientIp.ts`, `api/src/handlers.ts`, `api/src/index.ts`, `api/src/tableStore.ts`, `api/scripts/{list-gallery-email,reconcile-gallery-email,resend-gallery-email,gallery-retention,export-gallery-data,restore-gallery-data}.mjs`, `api/local.settings.example.json`, `api/package*.json`: API, persistencia, rate limit, correo, recuperación, retención y respaldo.
- `tools/gallery-sync/{publish.mjs,cleanup-previews.mjs,package*.json}`, `.github/workflows/gallery-sync.yml`: sincronización independiente, consistencia de publicación, limpieza manual y sin `sharp` en producción web/API.
- `tools/gallery-sync/{gallery,browser}.test.mjs`, `api/test/{gallery,boundaries}.test.ts`, `.github/workflows/validate.yml`: pruebas, inventario de rutas y CI. No se cambió el workflow de despliegue.
