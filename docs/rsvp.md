# RSVP real para invitaciones digitales

Este PR prepara confirmaciones de asistencia persistentes mediante Azure Functions administradas por Azure Static Web Apps y Azure Table Storage. Las demos de templates siguen siendo simuladas y nunca llaman a la API.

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

La suscripción Azure disponible durante la implementación no contiene una Static Web App vinculada a `mocampo86/partytime-web`. No se aprovisionó ni se modificó ningún recurso. La persistencia productiva debe verificarse solo después de identificar/configurar la Static Web App y la cuenta de almacenamiento correctas.

## Modelo de datos

Todos los registros usan el `eventId` interno UUID como `PartitionKey`, por lo que no se mezclan respuestas de distintos eventos y las escrituras pueden ser transaccionales dentro de la partición.

Entidades en `Rsvps`:

- `rsvp_<responseId>`: `id`, `eventId`, `guestName`, `attendance` (`yes`/`no`), `companions`, `message`, `createdAt`, `status`, `expiresAt`.
- `idem_<idempotencyKey>`: referencia al `responseId` creado originalmente y hash SHA-256 del contenido validado.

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

Protegido por Static Web Apps (`/api/admin*`) y nuevamente dentro de cada función:

- `GET /api/admin/events`
- `GET /api/admin/events/{eventId}/rsvps?attendance=all|yes|no&limit=1..200&offset=n`
- `GET /api/admin/events/{eventId}/rsvps.csv?attendance=all|yes|no`
- `DELETE /api/admin/events/{eventId}/rsvps/{responseId}`
- `POST /api/admin/retention-purge`

El usuario debe autenticarse con Microsoft Entra (`/.auth/login/aad`), tener el rol `rsvp_admin` y estar asignado al evento solicitado. Las respuestas usan UUID no secuenciales; un ID de respuesta no habilita leer ni modificar eventos no autorizados.

`/api/admin*` requiere `rsvp_admin` en `staticwebapp.config.json`. La interfaz `/admin/rsvp` se permite como shell público para mostrar los estados de inicio de sesión/acceso denegado, pero no contiene datos: todas las consultas y exportaciones siguen exigiendo `rsvp_admin` y autorización por evento. La interfaz además marca `noindex, nofollow`.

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

El evento de ejemplo actual permanece en borrador y con `rsvp.mode: "demo"`; ninguna invitación publicada queda habilitada por este PR. Para activar RSVP real:

1. Completar la configuración de Azure y los secretos.
2. Agregar `eventId` UUID al JSON público y al catálogo privado.
3. Cambiar `status` a `published` y `rsvp.mode` a `live`.
4. Ejecutar `npm test`, `npm run build`, `npm run test:api` y `npm run build:api`.
5. Probar en un entorno staging de Static Web Apps antes de publicar en producción.

## Seguridad y autenticación

El rol se llama `rsvp_admin` porque los roles personalizados de Static Web Apps solo admiten letras, números y `_`.

Configuración requerida fuera del repositorio:

- En Static Web Apps, ir a **Role management** y crear invitaciones con rol `rsvp_admin` para cuentas Microsoft Entra autorizadas.
- GitHub queda bloqueado como proveedor de login mediante `/.auth/login/github -> 404` en `staticwebapp.config.json`.
- `RSVP_ADMIN_EVENT_ACCESS_JSON` debe mapear el `userId` del principal (`claimsPrincipalData.userId`) a los UUID de evento autorizados.

Ejemplo sin credenciales:

```json
{
  "entra-object-id-de-administrador": ["11111111-1111-4111-8111-111111111111"]
}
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
| `RSVP_RETENTION_DAYS` | Días hasta `expiresAt`. Predeterminado `395`. |

`api/local.settings.json` está excluido por `.gitignore`.

## Almacenamiento requerido

Se necesita una cuenta **StorageV2 estándar** aprobada explícitamente. Recomendación inicial:

- Redundancia `Standard_LRS`.
- Tablas separadas `Rsvps` y `RsvpRateLimits`.
- Región elegida junto con el cliente considerando residencia/latencia y el acuerdo con Azure.
- No reutilizar una cuenta existente sin revisar aislamiento, permisos, monitoreo y datos previos.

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
func start --script-root api/dist --verbose
```

La UI Vite no incluye proxy a Functions. Para una prueba local integral se puede usar Azure Static Web Apps CLI, una URL temporal o un reverse proxy explícito. Sin ese proxy, la demo sigue funcionando y la página administrativa mostrará que no puede conectar con la API.

## Privacidad y retención

- Se recolectan únicamente nombre, decisión de asistencia, acompañantes y mensaje opcional.
- El formulario informa que los datos se usan para organizar la asistencia.
- Los logs de errores solo incluyen tipo de error/operación, nunca nombre, mensaje, payload, IP ni clave de idempotencia.
- La lista no es pública y la administración está restringida por Entra + rol + evento.
- `DELETE` elimina una confirmación concreta. `retention-purge` elimina respuestas cuyo `expiresAt` venció y conserva marcadores técnicos de idempotencia sin datos personales.
- Las Functions administradas no admiten timer triggers; la purga se ejecuta manualmente hasta aprobar un mecanismo programado externo (por ejemplo una Function separada o una tarea operativa autorizada).

Antes del uso con invitados reales en Uruguay, revisar la Ley 18.331 de Protección de Datos Personales, la normativa de la URCDP, el aviso de privacidad, responsable/encargado, plazos de retención y canales de ejercicio de derechos. Este documento no declara cumplimiento legal automático.

## Exportación CSV

El CSV usa UTF-8 con BOM y `;` como separador para mejorar la apertura regional en Excel. Las celdas van entre comillas y cualquier valor que comience con `=`, `+`, `-` o `@` se antepone con `'` para evitar ejecución como fórmula. No incluye secretos, IDs técnicos de partición ni cabeceras de seguridad.

## Checklist pendiente para producción

- [ ] Identificar la Static Web App real y confirmar plan/límites.
- [ ] Aprobar y crear la cuenta StorageV2 o autorizar una existente aislada.
- [ ] Configurar los secretos/settings listados.
- [ ] Crear/asignar invitaciones Entra con rol `rsvp_admin` y completar la matriz por evento.
- [ ] Agregar `eventId` y la entrada del catálogo privado para el primer evento.
- [ ] Desplegar en staging, realizar una confirmación real y verificarla en Table Storage.
- [ ] Probar 401/403, aislamiento por evento, CSV y eliminación administrativa.
- [ ] Revisar aviso legal y retención en Uruguay.
- [ ] Habilitar `status: "published"` y `rsvp.mode: "live"` solo después de esa validación.
