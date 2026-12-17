# RSVP real para invitaciones digitales

Solo `/invitaciones/prueba-rsvp` admite confirmaciones persistentes. Es una prueba pública para datos ficticios, no una invitación comercial. La demo `/invitaciones/demo/rose-gold` sigue siendo simulada y nunca llama a la API.

## Arquitectura

```text
React/Vite SPA
  -> POST/GET /api/* (proxy integrado de Static Web Apps)
  -> Azure Functions Node.js 22 (api/)
  -> Azure Table Storage (tablas Rsvps y RsvpRateLimits)
```

Se eligió esta arquitectura porque:

- Mantiene el sitio estático existente y agrega el menor backend posible.
- El plan Free de Static Web Apps admite Functions administradas HTTP y autenticación integrada.
- Table Storage es económico para un volumen inicial bajo y evita una base relacional.
- `/api` queda bajo el mismo origen, por lo que no se habilita CORS público adicional.
- Las credenciales quedan únicamente en configuración del servicio; el frontend no recibe secretos.

Infraestructura configurada por el responsable: `stapp-partyweb-web-prod-br-01` (Free), grupo `rg-partyweb-prod-01`, dominio `https://www.partytimeuy.com` y Storage `stpartywebprod01` (LRS). El PR no modifica recursos ni variables.

## Revisión y despliegue

Los PR a `main` ejecutan `Validar PartyTime`: instala ambos lockfiles con Node 22 y corre pruebas, tipos y builds sin secretos ni acceso a Azure. No hay previews ni despliegue al abrir el PR. Solo un push a `main` publica el frontend y las Functions de `api/`. Esperar revisión y aprobación antes del merge.

Antes del merge, comprobar en modo lectura la vinculación repo/rama/SWA y que las dos tablas configuradas existan en la cuenta indicada. El backend no las crea. Verificar también la asignación del UUID del piloto al administrador; el rol por sí solo no asigna eventos. Si falta una precondición, informar al responsable sin editar Azure ni exponer valores privados.

## Modelo de datos

Todos los registros usan el `eventId` interno UUID como `PartitionKey`, por lo que no se mezclan respuestas de distintos eventos y las escrituras pueden ser transaccionales dentro de la partición.

Entidades en `Rsvps`:

- `rsvp_<responseId>`: `id`, `eventId`, `guestName`, `attendance` (`yes`/`no`), `companions`, `message`, `createdAt`, `status`, `expiresAt`.
- `idem_<idempotencyKey>`: referencia al `responseId`, hash SHA-256 del contenido validado y el mismo `expiresAt` que la respuesta.

`RsvpRateLimits` guarda conteos por ventana usando una clave HMAC-SHA256 de IP + evento. La IP nunca se almacena en texto claro.

## API

### Público

`POST /api/invitations/{eventId}/rsvp`

Cabeceras:

- `Content-Type: application/json`
- `Idempotency-Key: <uuid>`

Cuerpo permitido:

```json
{
  "guestName": "Nombre y apellido",
  "attendance": "yes",
  "companions": 2,
  "message": "Mensaje opcional"
}
```

El servidor valida el evento contra `api/src/eventCatalog.ts`, no contra el JSON público del navegador. Rechaza:

- `eventId` inexistente o no UUID.
- Eventos en borrador, de demostración o no publicados.
- RSVP deshabilitado.
- Payload no JSON, campos extra, límites excedidos o acompañantes fuera de rango.
- Más de `RSVP_RATE_LIMIT_MAX_REQUESTS` por ventana y evento/IP.

Una repetición con la misma `Idempotency-Key` y el mismo contenido devuelve el `responseId` original sin duplicar el registro. Reutilizar la clave con contenido distinto devuelve `409 idempotency_conflict`. El nombre no se usa como clave ni como criterio de deduplicación.

### Administración

Protegido por Static Web Apps (`/api/rsvp-admin*`) y nuevamente dentro de cada función:

- `GET /api/rsvp-admin/events`
- `GET /api/rsvp-admin/events/{eventId}/rsvps?attendance=all|yes|no&limit=1..200&offset=n`
- `GET /api/rsvp-admin/events/{eventId}/rsvps.csv?attendance=all|yes|no`
- `DELETE /api/rsvp-admin/events/{eventId}/rsvps/{responseId}`
- `POST /api/rsvp-admin/retention-purge`

El usuario debe autenticarse con Microsoft Entra (`/.auth/login/aad`), tener el rol `rsvp_admin` y estar asignado al evento solicitado. Las respuestas usan UUID no secuenciales; un ID de respuesta no habilita leer ni modificar eventos no autorizados.

La interfaz `/admin/rsvp` es pública para permitir el inicio de sesión, pero no contiene datos. El prefijo retirado `/api/admin*` sigue protegido por `rsvp_admin` y no tiene alias. Las URLs nuevas exigen ese mismo rol en SWA y en cada Function.

### Incidente de registro y 401 (PR #5)

**Defecto reproducido.** En `a2328f0`, Core Tools 4.16.0 (host 4.1054.250.26428) solo indexó el POST público. Para cada uno de los cinco triggers privados informó `The specified route conflicts with one or more built in routes.` El [host de Functions](https://github.com/Azure/azure-functions-host/blob/dev/src/WebJobs.Script/Host/ScriptHost.cs) valida la ruta del trigger **antes** de añadir `/api`; `admin/` está reservado. Las pruebas que invocan un handler directamente no detectan este fallo. Con `rsvp-admin/` el mismo host indexó las seis Functions y el GET local con ingreso administrado deshabilitado devolvió 403 JSON.

**Evidencia de producción.** El [despliegue de GitHub Actions](https://github.com/mocampo86/partytime-web/actions/runs/49323930928) terminó correctamente para `a2328f0`. La configuración local de `dist/` era idéntica a la de `public/`; los nombres de los assets activos y la cabecera de la ruta piloto coincidían con el build y la regla de ese commit. El run no conservó un artefacto descargable y pedir `/staticwebapp.config.json` devolvió HTML. Esto no demuestra igualdad byte por byte con la configuración activa. Sin sesión, ambos dominios devolvieron 401 HTML, resultado esperado. El operador observó ese mismo resultado con sesión Entra y rol en `/.auth/me`. Sin acceso al recurso de producción ni a su traza autenticada no se puede atribuir ese 401 concreto únicamente al registro de rutas ni al evaluador de roles.

**Por qué no usar `allowedRoles: ["authenticated"]`.** No corrige la indexación y permitiría llegar al backend a cuentas sin el rol. El nombre `rsvp_admin` es válido, la regla privada aplica a todos los métodos y `/api/*` no cae en el fallback SPA. No cambiar la matriz de asignaciones para resolver HTML: se evalúa dentro del handler y una asignación ausente produce lista vacía o 404 JSON.

**Aceptación de este cambio (solo lectura).** Tras el despliegue aprobado, comparar el SHA de Production con el del run, confirmar selección de configuración y las seis Functions en el inventario/log de indexación disponible. Verificar que se trata de Functions administradas sin entrada directa. En cada dominio, por separado y en la misma sesión de navegador, contrastar `/.auth/me` con `GET /api/rsvp-admin/events`. Sin sesión o sin rol no debe haber datos; con rol y asignación se espera 200 JSON con solo los eventos asignados; con rol sin asignaciones, lista vacía. Un GET de respuestas de un evento no asignado debe devolver 404 JSON. Usar las cuentas existentes que correspondan; marcar como pendiente cualquier caso sin cuenta adecuada. No enviar confirmaciones ni ejecutar DELETE o purga en producción para este diagnóstico.

Si persiste HTML, anotar hora UTC, dominio, método, ruta sin identificadores, estado y tipo de contenido; contrastar en telemetría existente si hubo invocación (tener en cuenta el muestreo). Revisar que sea la misma sesión y origen, sin copiar cookies ni cabeceras. No adjuntar HAR, `/.auth/me`, CSV ni cuerpos al PR. Si hace falta revertir, hacerlo mediante PR revisado que revierta juntos panel, rutas y reglas, manteniendo el rol en ambas capas; el rollback reintroduce el defecto conocido de registro, no restaura el servicio privado. No cambiar datos ni settings.

## Configuración de eventos

El JSON público de una invitación live debe incluir:

```json
{
  "slug": "slug-publico",
  "eventId": "11111111-1111-4111-8111-111111111111",
  "status": "published",
  "features": { "rsvp": true },
  "rsvp": {
    "mode": "live",
    "fields": ["name", "attendance", "companions", "message"],
    "maxCompanions": 3
  }
}
```

Agregar la entrada correspondiente en `api/src/eventCatalog.ts`:

```ts
{
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'slug-publico',
  title: 'Título interno',
  status: 'published',
  rsvpEnabled: true,
  demo: false,
  maxCompanions: 3,
}
```

El ejemplo de esquema anterior no es una asignación. El único evento habilitado es `prueba-rsvp`, UUID **`1946e149-1451-41aa-9995-dac3c0f5fcc9`**. El catálogo comercial no lo enlaza y no se incluye en sitemap. `noindex, nofollow` desalienta la indexación; no restringe el acceso al formulario. El evento XV anterior sigue en borrador.

## Seguridad y autenticación

`x-ms-client-principal` es Base64, no una firma. La garantía de origen la da **exclusivamente el ingreso administrado de SWA**, que autentica e inyecta el principal; ni `Origin`, ni `Host`, ni una cabecera aportada por el cliente prueban su procedencia. La API rechaza toda administración por defecto. Configurar `RSVP_INGRESS=managed-swa` solo después de verificar que las Functions son administradas, no tienen entrada pública directa y que SWA controla las cabeceras. Este setting declara la topología; no autentica un proxy. No usarlo en Functions independientes o proxies no verificados. En local, solo habilitarlo en loopback con datos ficticios. La página de login es pública; ningún dato se embebe en ella.

Por defecto las confirmaciones comparten un cupo por evento. Para habilitar cupos por IP, comprobar en staging con clientes conocidos que el ingreso administrado de SWA entrega una cadena `X-Forwarded-For` no ambigua de una o dos posiciones, con el cliente en la **primera** posición; Azure puede agregar puertos y un segundo salto de infraestructura. Comprobar además que un prefijo inventado por el cliente no queda aceptado como primera posición. No registrar IP ni cabeceras completas. Solo entonces activar `RSVP_TRUST_PROXY_IP=true`. El código toma una única IP literal de la primera posición, quita un puerto IPv4 o IPv6 entre corchetes, normaliza IPv6 y rechaza cadenas de más de dos posiciones o inválidas; si falta o es ambigua, usa el cupo compartido. Si cambia el proxy, desactivar y verificar nuevamente. NAT o un proxy compartido pueden limitar a varios invitados a la vez.

El rol se llama `rsvp_admin` porque los roles personalizados de Static Web Apps solo admiten letras, números y `_`.

Configuración requerida fuera del repositorio:

- En Static Web Apps, ir a **Role management** y crear invitaciones con rol `rsvp_admin` para cuentas Microsoft Entra autorizadas.
- GitHub queda bloqueado como proveedor de login mediante `/.auth/login/github -> 404` en `staticwebapp.config.json`.
- `RSVP_ADMIN_EVENT_ACCESS_JSON` es un objeto JSON, sin comillas externas. Reemplazar solo `<clientPrincipal.userId>` por el valor de `clientPrincipal.userId` de `/.auth/me` en este mismo sitio. No usar correo, nombre ni asumir que coincide con el object ID de Entra. No publicar esa respuesta ni el identificador real en el PR.

Ejemplo sin credenciales:

```json
{"<clientPrincipal.userId>":["1946e149-1451-41aa-9995-dac3c0f5fcc9"]}
```

Si se necesita restringir Entra a un tenant específico, evaluar el registro de proveedor personalizado disponible en el plan de Static Web Apps correspondiente antes de habilitar producción.

## Variables de entorno

Crear una copia de `api/local.settings.example.json` como `api/local.settings.json` solo para desarrollo local. En producción configurar estos valores como **Application settings** de la Static Web App/Function, nunca en `VITE_*` ni en el repositorio:

| Variable | Uso |
| --- | --- |
| `AZURE_TABLES_CONNECTION_STRING` | Connection string de la cuenta StorageV2 aprobada. |
| `RSVP_TABLE_NAME` | Tabla de respuestas. Predeterminado `Rsvps`. |
| `RSVP_RATE_LIMIT_TABLE_NAME` | Tabla de límites. Predeterminado `RsvpRateLimits`. |
| `RSVP_RATE_LIMIT_SECRET` | Secreto aleatorio para HMAC de buckets de IP. Rotarlo invalida ventanas activas. |
| `RSVP_RATE_LIMIT_WINDOW_SECONDS` | Predeterminado `60`. |
| `RSVP_RATE_LIMIT_MAX_REQUESTS` | Predeterminado `5`. |
| `RSVP_ADMIN_EVENT_ACCESS_JSON` | Matriz privada `userId -> [eventId]`. |
| `RSVP_INGRESS` | Sin valor: administración bloqueada. `managed-swa` solo para el ingreso verificado. |
| `RSVP_TRUST_PROXY_IP` | Predeterminado desactivado; requiere `managed-swa` y verificar la topología. |
| `RSVP_RETENTION_DAYS` | Días hasta `expiresAt`. Predeterminado `395`. |

`api/local.settings.json` está excluido por `.gitignore`.

## Almacenamiento requerido

Usar únicamente la cuenta ya aprobada. Comprobaciones:

- Redundancia `Standard_LRS`.
- Tablas separadas `Rsvps` y `RsvpRateLimits`.
- Verificar permisos de lectura, escritura y eliminación de entidades, incluidos lotes transaccionales. No se necesita permiso para crear tablas.

El connection string puede ser de cuenta o SAS con permisos mínimos sobre tablas. La opción inicial usa connection string porque las Functions administradas de SWA no ofrecen managed identity ni referencias a Key Vault; si esos controles son obligatorios, migrar a **Bring your own Functions** antes de producción.

## Costos estimados

Los precios dependen de región, moneda, redundancia y contrato. Referencias oficiales:

- Static Web Apps: https://learn.microsoft.com/azure/static-web-apps/plans
- Table Storage: https://azure.microsoft.com/pricing/details/storage/tables

Para decenas/cientos de RSVP mensuales, la capacidad y transacciones de Table Storage normalmente representan centavos de USD por mes. Static Web Apps Free no tiene SLA; Standard puede ser necesario si se requieren SLA, más de 25 administradores por invitaciones, reglas de IP, custom roles programáticos, managed identity, Key Vault o triggers no HTTP. No crear ni pagar recursos sin aprobación.

## Desarrollo local

Frontend:

```bash
npm install
npm test
npm run build
npm run dev
```

API:

```bash
npm --prefix api ci
npm --prefix api test
npm --prefix api run build
```

Para ejecutar Functions localmente se requieren Azure Functions Core Tools y Azurite (o una connection string de desarrollo aprobada). Ejemplo conceptual:

```bash
cp api/local.settings.example.json api/local.settings.json
func start --script-root api
```

La UI Vite no incluye proxy a Functions. Para una prueba local integral se puede usar Azure Static Web Apps CLI, una URL temporal o un reverse proxy explícito. Sin ese proxy, la demo sigue funcionando y la página administrativa mostrará que no puede conectar con la API.

## Privacidad y retención

- Se recolectan únicamente nombre, decisión de asistencia, acompañantes y mensaje opcional.
- El formulario informa que los datos se usan para organizar la asistencia.
- Los logs de errores solo incluyen tipo de error/operación, nunca nombre, mensaje, payload, IP ni clave de idempotencia.
- La lista no es pública y la administración está restringida por Entra + rol + evento.
- `DELETE` elimina la respuesta. El marcador evita recrearla con un reintento hasta su vencimiento y purga. Respuesta y marcador vencen al mismo tiempo (`RSVP_RETENTION_DAYS`); una vez purgados, la clave puede volver a usarse. Los buckets se particionan por evento, no guardan la IP y vencen al final de su ventana.
- Table Storage no elimina estas filas por sí solo. Asignar un responsable por evento para ejecutar diariamente `POST /api/rsvp-admin/retention-purge` y tras el cierre del evento, antes de retirar su asignación. Se recorren solo sus particiones y se borran filas vencidas en ambas tablas; `removed` cuenta solo respuestas. Registrar fecha, resultado y errores sin datos personales; repetir si hay interrupciones y comprobar que no quedan vencidas. Hasta la ejecución física los datos persisten. Si existieran datos piloto previos sin `expiresAt` o buckets con la partición antigua, inventariarlos y acordar una limpieza manual separada: esta purga no los elimina.
- Las Functions administradas no admiten timer triggers; la purga se ejecuta manualmente hasta aprobar un mecanismo programado externo (por ejemplo una Function separada o una tarea operativa autorizada).

Antes del uso con invitados reales en Uruguay, revisar la Ley 18.331 de Protección de Datos Personales, la normativa de la URCDP, el aviso de privacidad, responsable/encargado, plazos de retención y canales de ejercicio de derechos. Este documento no declara cumplimiento legal automático.

## Exportación CSV

El CSV usa UTF-8 con BOM y `;` como separador para mejorar la apertura regional en Excel. Las celdas van entre comillas y cualquier valor que comience con `=`, `+`, `-` o `@` se antepone con `'` para evitar ejecución como fórmula. No incluye secretos, IDs técnicos de partición ni cabeceras de seguridad.

## Aceptación en producción (después del merge aprobado)

1. En Actions verificar que el deploy de `main` para el SHA aprobado terminó compilando tanto el sitio como la API (`dist/index.js` dentro de `api/`). Contrastar el SHA y entorno Production en la SWA. Un frontend accesible no demuestra que las Functions estén desplegadas.
2. Desde `https://www.partytimeuy.com`, abrir directamente la ruta del piloto. Verificar el título de prueba, las imágenes, la cabecera `X-Robots-Tag` y meta robots `noindex, nofollow`. En la demo comercial, probar el formulario con la pestaña Red abierta: debe indicar simulación sin ningún POST.
3. En el piloto, enviar un nombre inventado, asistencia afirmativa y dos acompañantes. En Red esperar POST 201, `application/json` y recibo con UUID, `submitted` y fecha. Repetir ese POST público con la misma clave y cuerpo: esperar 200 y el mismo recibo. No guardar capturas de cabeceras. Si se pierde la respuesta, reintentar sin editar: cambiar datos genera una nueva clave y podría guardar otra respuesta.
4. Entrar a `/admin/rsvp` mediante Microsoft Entra. Verificar que sin sesión o sin rol la API deniega el acceso sin datos; con rol y asignación el panel lista el piloto. Un `200` HTML en lugar de JSON en la API indica un fallo de routing. Con rol pero sin asignación se espera una lista de eventos vacía. Una consulta a un UUID no asignado no debe devolver datos (404 del handler); las pruebas locales cubren dos eventos sin crear un segundo evento real.
5. Tras recargar el panel, verificar que hay una sola fila nueva y que el resumen aumentó en una respuesta afirmativa, dos acompañantes y tres personas. Enviar además una negativa ficticia; alternar filtros rápidamente y comprobar que la lista y el CSV respeten el último filtro y el resumen siga siendo del evento completo. Abrir el CSV en Excel, verificar columnas, tildes y cantidades. No adjuntar el archivo al PR.
6. Para los registros ficticios creados en esta prueba, cancelar primero la eliminación y verificar que la fila permanece. Solo tras confirmar registro y evento, aceptar y recargar: la fila desaparece y se recalcula el resumen. No usar la purga global para limpiar pruebas. Registrar únicamente SHA, fecha y resultados.

**Límite compartido.** En producción conservar `RSVP_TRUST_PROXY_IP=false` salvo verificación explícita. Un invitado puede agotar el cupo de otros; ante 429 esperar `Retry-After`, no hacer pruebas de carga. Antes de proponer un cambio, verificar documentalmente el ingreso exclusivo de SWA y que la primera posición de `X-Forwarded-For` sea el cliente, incluso si lleva puerto; el último salto puede ser infraestructura de Azure. En un entorno controlado ya autorizado, contrastar dos salidas de red conocidas: cada primera IP debe coincidir con la salida esperada, y un prefijo inventado por el cliente debe ser eliminado por SWA o hacer que la cadena se rechace por ambigua. Comparar en memoria y registrar solo pasa/falla, nunca direcciones, cabeceras ni identificadores. Si no se puede demostrar el origen, hay otro proxy, NAT ambiguo o cambia la topología, mantener el cupo compartido.

## Desactivación y rollback

- Para detener **escrituras del piloto**, preparar un PR que ponga `rsvpEnabled: false` en el catálogo servidor y deshabilite el formulario en el JSON público. Actualizar las pruebas de catálogo para la política desactivada. Conservar el acceso administrativo necesario para retención. Tras revisión, merge y deploy desde `main`, comprobar que ya no se presenta el formulario y el endpoint rechaza antes de escribir (`409 rsvp_disabled`).
- Para retirar **toda la API**, detener primero las escrituras como se indica arriba. Luego restaurar frontend y workflow previos (`api_location: ""`, sin build del backend) mediante un PR revisado contra `main`, sin reescribir el historial. Tras el despliegue aprobado verificar explícitamente que las rutas administrativas y públicas ya no están atendidas por las Functions anteriores; omitir `api_location` no constituye por sí solo prueba de retirada. Si siguen activas, mantener el evento deshabilitado y escalar al responsable.
- No borrar tablas, asignaciones, datos ni settings como rollback. Acordar la purga de vencidos antes de retirar la API: sin ella, el panel ya no puede ejecutar la purga. No hay timer, SLA de Free ni garantía de entrega de un envío si se cierra la página. La evaluación legal sigue pendiente antes de usar datos reales.
