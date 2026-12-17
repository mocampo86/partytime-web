# Galerías de selección de PartyTime

El enlace que se comparte es `https://www.partytimeuy.com/eventos/<id>`. No hay catálogo público ni entrada en el menú. El nombre de un evento activo es visible antes de ingresar su código. La activación requiere una configuración deliberada: sin catálogo, el backend no ofrece eventos; abrir un PR no despliega ni genera previews.

## Cómo funciona

1. El publicador de GitHub Actions recorre el prefijo de originales por páginas de 500. Compara una huella de rutas, ETags y receta; si nada cambió, no lee las fotos ni las reprocesa. Si cambió el inventario, reutiliza los derivados existentes y procesa las novedades de una en una. La ejecución programada no requiere visitas al sitio. Si una primera carga muy grande supera el límite del runner, el siguiente ciclo reanuda el inventario reutilizando los derivados ya escritos.
2. En `GalleryData`, partición `eventId`, una transacción crea `path:<hash>` y `number:<n>` y actualiza `counter` con ETag. Nunca se borran estas filas. Reemplazar el contenido de una misma ruta conserva su número; renombrarla crea otro. **No reutilizar el ID para otro evento ni intercambiar el conjunto de originales por otro.**
3. El derivado es WebP de calidad 78, autoorientado, sin metadatos originales, con «PartyTime» semitransparente en los píxeles centrales. Máximo 1000 px sin ampliar. El índice privado contiene la correspondencia número/ruta, en páginas de 48. `published` cambia de versión al terminar; una falla de conexión no publica un índice parcial. Una foto ilegible, mayor de 64 MiB o de más de 80 megapíxeles se omite. Los avisos del job incluyen la ruta del archivo omitido porque es necesaria para corregirlo; no incluyen códigos, formularios ni credenciales. Corregir/reemplazar el archivo para reintentar.
4. La Function emite una cookie firmada de cuatro horas específica del evento. Solo después de verificarla entrega números, dimensiones y URLs de **una sola preview**, de lectura y con vencimiento de hasta 15 minutos, nunca posteriores a la sesión. No entrega URLs de originales, índices, rutas ni credenciales de cuenta. No abrir el contenedor de previews al público: los manifiestos también son privados.
5. Una selección se confirma en Table antes del correo. La cabecera `selection:<clave de idempotencia>` contiene contacto, referencia UUID, evento, instante UTC, cantidad, versión e información del envío. La partición `referencia` almacena `detail:00000000`, etc., con pares número/ruta divididos bajo el límite de 64 KiB por propiedad. `ready=true` indica que todos los bloques se almacenaron. No usar registros incompletos para atender pedidos.

## Preparar Azure (operador autorizado)

No hace falta una Function App separada, cola, timer ni base SQL. Reutilizar SWA con Functions HTTP Node 22 y, si procede, la cuenta Storage con Blob y Table del proyecto. **No se aprovisionan recursos ni se modifican permisos en el código.** Para practicar, usar Azurite.

1. Storage → **Containers**: elegir/crear el contenedor de originales y uno diferente para derivados, por ejemplo `gallery-previews`, con acceso anónimo **Private**. Preferir originales privados; no modificar el acceso de contenedores existentes que use el sitio. No se requiere CORS público para mostrar `<img>`. El backend y el runner deben tener conectividad de red a los recursos.
2. Storage → **Tables**: preparar `GalleryData` y reutilizar `RsvpRateLimits` o preparar una tabla independiente. No usar `Rsvps`/`Invitations` para datos de galería. Guardar una copia recuperable de `GalleryData` antes de cualquier operación de mantenimiento: perder los contadores/mapeos rompe la numeración histórica.
3. Si no existe correo adecuado y se autoriza el gasto: preparar **Email Communication Services**, elegir la geografía apropiada, aprovisionar un dominio administrado o verificar el propio con los registros DNS que indique Azure. En **Communication Services → Email → Domains**, conectar el dominio de la misma geografía. Comprobar la dirección de remitente habilitada y los límites de envío. Guardar la cadena de conexión de **Communication Services**, no la del Storage. No se cambia el correo del sitio ni se configura SMTP.
4. SWA → **Environment variables / Configuration**: cargar los valores de API indicados abajo para el entorno correcto. Ninguno lleva prefijo `VITE_`. Aplicar únicamente tras revisión. No adjuntar `.env`, cadenas, capturas de tablas o SAS al repositorio/PR.
5. GitHub → **Settings → Secrets and variables → Actions**: configurar los valores del publicador. Proteger `main` y limitar quién puede cambiar workflows, variables o secretos. Mantener `GALLERY_SYNC_ENABLED` apagado hasta tener aprobación; luego ponerlo en `true`. El job solo se ejecuta desde `main`, a los minutos 13 y 43 UTC o vía **Actions → Publicar galerias → Run workflow**. No corre en PR/forks con credenciales productivas. Un job con error deja la última publicación completa disponible.

### Variables

| Variable | Dónde | Valor o función |
|---|---|---|
| `GALLERY_EVENTS_JSON` | SWA y Actions (variable) | Mismo array JSON de metadatos, **sin códigos ni SAS**. Por defecto `[]`. |
| `GALLERY_CODE_<EVENTO>` | Solo SWA, secreto | Código aleatorio no reutilizado; el catálogo referencia el nombre de esta variable. Rotarlo invalida cookies anteriores. |
| `GALLERY_SESSION_SECRET` | Solo SWA, secreto | Al menos 32 caracteres de alta entropía, generado fuera del repositorio; rotarlo revoca todas las sesiones. |
| `GALLERY_ORIGIN` | Solo SWA | Origen exacto del sitio sin `/` final, por ejemplo `https://www.partytimeuy.com`. Para localhost usar el origen SWA local. Usar un dominio canónico para los POST. |
| `AZURE_TABLES_CONNECTION_STRING` | SWA | Conexión Table existente; lectura/escritura de solicitudes, lectura de `published` y contadores de intentos. No requiere permisos para crear tablas. |
| `GALLERY_TABLE_CONNECTION` | Actions, secreto | Conexión Table del publicador, inyectada como `AZURE_TABLES_CONNECTION_STRING`; limitar a la tabla de galería si es posible. |
| `GALLERY_TABLE_NAME` | Ambos | `GalleryData` por defecto. |
| `GALLERY_RATE_TABLE_NAME` | SWA | `RsvpRateLimits` por defecto; particiones `gallery:<id>` separadas de RSVP. |
| `GALLERY_TRUST_SWA_IP` | SWA | Por defecto no confiar en IP reenviada. Habilitar `true` solo tras verificar ingreso administrado exclusivo, que normaliza el último salto de `X-Forwarded-For`, y `RSVP_INGRESS=managed-swa`. Sin esto el límite se comparte entre clientes del evento. |
| `GALLERY_BLOB_CONNECTION_STRING` | Ambos, secreto | Conexión a la cuenta de previews. La API necesita clave compartida para firmar SAS por blob; no darle la conexión de originales si se usan cuentas distintas. El publicador necesita escribir objetos y comprobar la privacidad del contenedor. |
| `GALLERY_PREVIEW_CONTAINER` | Ambos | Nombre del contenedor privado, no URL. |
| `GALLERY_SOURCE_CONNECTION_STRING` | Solo Actions, secreto | Permisos de lectura/listado para los originales. Puede omitirse si el contenedor admite **listar** anónimamente. Con credencial se admite una cuenta de origen por ejecución. Nunca agregar tokens a `containerUrl`. |
| `GALLERY_EMAIL_CONNECTION_STRING`, `GALLERY_EMAIL_SENDER` | Solo SWA; la conexión es secreta | Credencial ACS y remitente verificado. El destinatario fijo del backend es `manuocampo1986@gmail.com`. |
| `GALLERY_SYNC_ENABLED` | Actions (variable) | `true` habilita el trabajo; desactivarlo detiene futuras publicaciones, no el acceso a lo ya publicado. |

Una clave de cuenta de Storage tiene más permisos que los estrictamente necesarios. Para limitar el alcance, usar cuentas separadas cuando corresponda y credenciales restringidas en el publicador; no pasarle secretos de sesión/códigos/ACS. En una evolución sin claves compartidas, sustituir la firma de previews por SAS de delegación con identidad administrada.

## Agregar un evento y cargar fotos

1. Elegir un id nuevo (minúsculas ASCII, números, guiones). Guardar un código aleatorio en una variable de SWA. No utilizar datos de clientes en nombres de recursos.
2. Añadir al array `GALLERY_EVENTS_JSON` de ambos entornos un objeto como el siguiente. Reemplazar los ejemplos; `date` puede omitirse y `prefix: ""` abarca el contenedor. La opacidad se admite entre 0.15 y 0.85.

   ```json
   [{"id":"sofia-15","name":"Cumpleaños de Sofía","date":"2026-12-12","active":false,"codeEnv":"GALLERY_CODE_SOFIA15","containerUrl":"https://CUENTA.blob.core.windows.net/originales","prefix":"sofia-15/","watermarkOpacity":0.45}]
   ```

3. Cargar JPEG/JPG, PNG o WebP en el prefijo exacto usando Portal/Storage Explorer. No subir un índice ni renombrar archivos después de entregar números. Activar la entrada en Actions; dejar que termine un ciclo (o dispararlo manualmente). Comprobar job exitoso y fila `published` para el evento. Entonces activar en SWA y compartir enlace y código por el canal elegido.
4. Para añadir/quitar fotos, modificar los blobs de origen: se publican automáticamente en el próximo ciclo exitoso. Para variar la marca, cambiar la opacidad y sincronizar. No borrar previews o manifiestos en uso; si se pierden por accidente restaurar una copia y verificar consistencia antes de abrir el evento. Para cerrar acceso, `active:false` en SWA **y** Actions.

## API y recuperación

Todas las rutas están bajo `/api/galleries/{eventId}` y responden JSON no cacheable. `GET` en la raíz entrega solo nombre, fecha y estado de sesión; `POST /session` recibe `{code}`. `GET /photos?page=0` y `POST /photos/resolve` (`numbers`, hasta 48 por página) exigen cookie; `POST /selections` recibe `first,last,email,phone,numbers` y cabecera UUID `Idempotency-Key`. Sin listado de eventos ni endpoint público de solicitudes. Origen exacto y JSON obligatorios para POST. El límite de 2 MiB por cuerpo de selección es técnico, no una cuota comercial. Por minuto, evento y bucket: 10 intentos de acceso, 20 envíos y 240 consultas por tipo. Si el usuario recibe 429, esperar `Retry-After`.

- Buscar la cabecera en Table Explorer por `PartitionKey = eventId` y `reference = UUID`. Verificar `ready=true`, leer su partición de detalles y contactar al cliente con acceso autorizado. La fecha local se presenta en `America/Montevideo`; se conservan las rutas en el momento del envío incluso si el origen cambia.
- `pending`: solicitud lista pero no reclamada para correo. El reintento del mismo cliente/clave recupera la referencia y puede reclamar el envío. `sending`: único proceso autorizado por ETag, `operationId` persistido antes de invocar ACS. `accepted`: ACS informó `Succeeded`, **no** prueba recepción en bandeja. `failed`: rechazo confirmado o falta de configuración detectada antes de invocar el proveedor. `uncertain`: hubo timeout, fallo de transporte o no hubo resultado definitivo tras una invocación posible. Si se interrumpe la Function puede quedar `sending`.
- Para `uncertain`/`sending`: en una estación autorizada, compilar API, cargar mediante entorno seguro la conexión Tables y ACS y ejecutar `node api/scripts/reconcile-gallery-email.mjs <eventId> <uuid-de-la-rowKey-selection>`. Consulta por `operationId` con **GET**, actualiza estado terminal con ETag, nunca envía correo. También puede consultarse en los registros autorizados de ACS. Si no se encuentra el ID, no asumir que es seguro reenviar. Atender la solicitud guardada; un reenvío manual debe decidirse tras verificar, no por cada reintento HTTP.
- Ante `failed`, consultar estado/error sanitizado, verificar dominio, remitente, cuota y operación en ACS. Las fotos no se adjuntan. El tamaño máximo de mensaje del proveedor también aplica a listas de rutas muy grandes: el pedido sigue íntegro en Tables.
- Definir con PartyTime la retención de datos personales y backups. Al vencer el plazo, un operador autorizado elimina **cabecera y partición de detalles** del pedido; al limpiar límites, solo filas vencidas `expiresAt` de las particiones `gallery:`. Estas tablas no tienen TTL automático. No purgar `counter`, `number:`, `path:`, `published`, ni filas de RSVP con este procedimiento.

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

En PowerShell: `$env:GALLERY_LARGE_TEST='true'; npm --prefix tools/gallery-sync test`. La suite levanta Azurite aislado en memoria, crea únicamente recursos ficticios en localhost y nunca usa una credencial de ACS real. Comprueba 1001 originales, paginación, race de numeración, estabilidad tras bajas/altas, watermark, cookie, rate limiting, persistencia y reintento con correo no disponible. Chromium verifica el layout móvil y escritorio en el build Vite con respuestas HTTP simuladas, incluyendo recarga, pérdida de respuesta y limpieza tras el recibo. Vitest cubre el contrato de ACS y mantiene las suites existentes.

Para prueba manual: iniciar Azurite, crear contenedores/tablas locales, usar `UseDevelopmentStorage=true`, configurar eventos ficticios y secretos locales en `api/local.settings.json` (ignorado). Exportar las variables del publicador en esa terminal, `npm --prefix tools/gallery-sync run sync`. Con API compilada, iniciar `func start` en `api/` y `swa start dist --swa-config-location public --api-devserver-url http://localhost:7071` en la raíz. Abrir directamente la ruta a través de SWA, recargar, revisar `X-Robots-Tag`, probar acceso incorrecto/correcto y comparar RSVP. Usar `localhost` o HTTPS para cookies Secure. En un entorno autorizado posterior, probar **un** envío real (confirmar destinatario y Reply-To), verificar bandeja, referencia en Tables y ausencia de doble envío; la suite no sustituye esta comprobación.

## Costos y límites

Ejemplo de dimensionamiento, **no cotización**: 1000 previews de 120 KB son ~0.12 GB por versión completa; 50 visitas completas transfieren ~6 GB más los índices. En 30 días hay 1440 ciclos: para un único evento estable de 1000 originales, ~2880 páginas de listado de origen, más comprobación de permisos/puntero. La primera carga requiere 1000 lecturas de originales, 1000 escrituras de preview y 1000 transacciones de numeración. Los reemplazos conservan derivados/versiones previas: presupuestar su crecimiento y revisar su retención. Con 100 selecciones se facturan hasta 100 envíos de ACS más el volumen de texto.

Calcular con las tarifas vigentes de la región: `GB-mes × tarifa Hot LRS + operaciones por clase + egreso facturable + emails y MB ACS + minutos Actions por encima de franquicia`. Como ejemplo puramente ilustrativo, a USD 0.02/GB-mes, 0.09/GB de egreso y 0.00025/email, las tres partidas del escenario serían ~USD 0.0024, 0.54 y 0.025 respectivamente, **antes** de transacciones, franquicias, minutos y tributos. Si cada ciclo consume dos minutos de runner, son ~2880 minutos/mes; en repos privados esto puede dominar el costo. Revisar [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/) y [facturación de Actions](https://docs.github.com/billing/concepts/product-billing/github-actions). No se contrata nada desde el PR.

El cron no es en tiempo real: Actions puede demorarlo o desactivar el programador en repositorios públicos inactivos. Supervisar los runs. La sesión no protege **originales públicos** que alguien pueda obtener por su URL. Usar originales privados; una preview firmada ya emitida puede compartirse durante su breve vigencia y una ya descargada puede copiarse. Ni la marca ni bloquear clic derecho impiden capturas. `noindex` es una instrucción a buscadores, no autenticación.

## Mapa de cambios

- `src/App.tsx`, `src/invitations/reservedPaths.ts`, `api/src/invitations/names.ts`, `public/staticwebapp.config.json`: ruta privada de selección, namespace reservado, rewrite y noindex.
- `src/gallery/{EventGallery,ConfirmationForm,PhotoGrid}.tsx`, `src/gallery/client.ts`, `src/styles/event-gallery.css`: UI, persistencia local y cliente HTTP.
- `api/src/gallery/{config,storage,routes,validation,selections,email}.ts`, `api/src/index.ts`, `api/src/tableStore.ts`, `api/scripts/reconcile-gallery-email.mjs`, `api/local.settings.example.json`, `api/package*.json`: API, persistencia, rate limit compartido, proveedor y recuperación.
- `tools/gallery-sync/{publish.mjs,package*.json}`, `.github/workflows/gallery-sync.yml`: sincronización independiente, sin `sharp` en producción web/API.
- `tools/gallery-sync/{gallery,browser}.test.mjs`, `api/test/{gallery,boundaries}.test.ts`, `.github/workflows/validate.yml`: pruebas, inventario de rutas y CI. No se cambió el workflow de despliegue.
