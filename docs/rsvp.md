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

## CI sin despliegue y activación posterior

Los PR a `main` ejecutan `Validar PartyTime`: instala ambos lockfiles con Node 22, corre pruebas, tipos y builds sin secretos ni acceso a Azure. El workflow de producción solo se ejecuta al hacer push a `main` y mantiene `api_location: ""`: publica el frontend, no `api/`. No hay creación ni cierre automático de previews. Si hay protección de rama, el mantenedor debe verificar que el check requerido sea `validate`, no el antiguo deploy de preview.

La ejecución `46640601662` reportó el límite de entornos de staging. Reintentar ese despliegue no libera capacidad. Para investigarlo:

1. Identificar en modo lectura la suscripción, grupo y SWA vinculados a este repo/rama. En **Environments** del recurso, listar producción y previews; contrastar PR, último despliegue, propietario y uso actual con GitHub.
2. Comparar el inventario con la cuota del plan. No inferir que un entorno es descartable solo por su antigüedad ni cerrar PR para liberar espacio. Si no hay identificación inequívoca, detenerse.
3. Preferir un staging aislado ya autorizado. Si hace falta liberar capacidad, el propietario debe confirmar que un preview concreto ya no se usa y aprobar por separado su retiro manual; nunca elegir producción. Volver a comprobar inventario y cuota. Un cambio de plan requiere aprobación de costo.

**Activación en dos pasos, fuera de este PR:** primero configurar un staging aprobado con almacenamiento, settings y asignaciones de prueba aislados; probar allí una copia del sitio con un evento ficticio. En el bloque `with` de la acción `Azure/static-web-apps-deploy@v1`, el cambio exacto para desplegar el backend es reemplazar `api_location: ""` por:

```yaml
api_location: "api"
api_build_command: "npm ci && npm run build"
```

En staging verificar por el origen SWA el envío, reintento simultáneo, persistencia, login Entra, 401/403, aislamiento entre dos eventos, CSV, borrado y purga. Solo después de esa prueba integral y aprobación del responsable, proponer ese mismo cambio en `.github/workflows/azure-static-web-apps-polite-ground-0500b3510.yml` con los settings de producción preparados. No publicar un evento real antes de completar ambos pasos.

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
3. Cambiar `status` a `published` y `rsvp.mode` a `live` solo en la copia aislada de staging para la prueba.
4. Ejecutar `npm test`, `npm run build`, `npm run test:api` y `npm run build:api`.
5. Probar en un entorno staging de Static Web Apps antes de publicar en producción.

## Seguridad y autenticación

`x-ms-client-principal` es Base64, no una firma. La garantía de origen la da **exclusivamente el ingreso administrado de SWA**, que autentica e inyecta el principal; ni `Origin`, ni `Host`, ni una cabecera aportada por el cliente prueban su procedencia. La API rechaza toda administración por defecto. Configurar `RSVP_INGRESS=managed-swa` solo después de verificar que las Functions son administradas, no tienen entrada pública directa y que SWA controla las cabeceras. Este setting declara la topología; no autentica un proxy. No usarlo en Functions independientes o proxies no verificados. En local, solo habilitarlo en loopback con datos ficticios. La página de login es pública; ningún dato se embebe en ella.

Por defecto las confirmaciones comparten un cupo por evento. Para habilitar cupos por IP, comprobar en staging con clientes conocidos que el proxy sobrescribe o agrega **al final** de `X-Forwarded-For` la dirección del cliente sin puerto y sin saltos intermedios variables. No registrar IP ni cabeceras completas. Solo entonces activar `RSVP_TRUST_PROXY_IP=true`. El código toma una única IP literal del último salto, normaliza IPv6 e ignora el prefijo; si falta, es ambigua o inválida, usa el cupo compartido. Si cambia el proxy, desactivar y verificar nuevamente. NAT o un proxy compartido pueden limitar a varios invitados a la vez.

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
| `RSVP_INGRESS` | Sin valor: administración bloqueada. `managed-swa` solo para el ingreso verificado. |
| `RSVP_TRUST_PROXY_IP` | Predeterminado desactivado; requiere `managed-swa` y verificar la topología. |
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
- `DELETE` elimina la respuesta. El marcador evita recrearla con un reintento hasta su vencimiento y purga. Respuesta y marcador vencen al mismo tiempo (`RSVP_RETENTION_DAYS`); una vez purgados, la clave puede volver a usarse. Los buckets se particionan por evento, no guardan la IP y vencen al final de su ventana.
- Table Storage no elimina estas filas por sí solo. Asignar un responsable por evento para ejecutar diariamente `POST /api/admin/retention-purge` y tras el cierre del evento, antes de retirar su asignación. Se recorren solo sus particiones y se borran filas vencidas en ambas tablas; `removed` cuenta solo respuestas. Registrar fecha, resultado y errores sin datos personales; repetir si hay interrupciones y comprobar que no quedan vencidas. Hasta la ejecución física los datos persisten. Si existieran datos piloto previos sin `expiresAt` o buckets con la partición antigua, inventariarlos y acordar una limpieza manual separada: esta purga no los elimina.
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
