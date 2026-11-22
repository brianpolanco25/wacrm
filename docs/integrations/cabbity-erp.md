# Demo: el CRM trabaja con Cabbity ERP

El bot de IA del CRM consulta el ERP (crecebit) por function calling con el mismo motor de
integraciones que usa Cabbity Health. No hay cliente HTTP propio: solo una definición versionada en
`src/lib/integrations/catalogs/cabbity-erp.ts` (7 lecturas) y dos extensiones del motor:

- la cabecera `X-WhatsApp-Number` la rellena el CRM con el teléfono del contacto de la conversación
  (`auto: 'contact_phone'`); el modelo nunca la ve ni la puede mandar;
- `enviar_pdf_factura` devuelve un archivo: el CRM lo descarga con la clave de servicio y lo envía a
  la conversación como documento (`ai_policy.delivers_document`, solo `application/pdf`).

La API del ERP es la del asistente de WhatsApp de la #1567 (`Authorization: Bearer <clave>` +
`X-WhatsApp-Number`). Mientras la #1567 no esté desplegada, «Probar conexión» da 404.

## 1. Requisitos

- #1567 desplegada en `https://api.cabbity.com/api/v1` (`GET /assistant/tools` responde con la clave).
- El CRM atendido por https (la validación de la integración bloquea localhost e IPs privadas: en
  local, usa un túnel https).
- El plan de la cuenta incluye la feature **Integraciones con otras apps** (`integrations`), y la
  cuenta tiene un número de WhatsApp conectado y la IA en `auto_reply`.

## 2. Cargar el catálogo

```bash
node --env-file=.env.local scripts/integrations-bootstrap-catalog.ts cabbity-erp
```

Igual que con Health: la primera vez crea la integración **inactiva** y sus operaciones; después solo
actualiza textos, parámetros y orden, sin tocar `slug` ni `is_active`.

## 3. Activarla

**Operador** (`/platform` → Integraciones → Cabbity ERP): revisar las operaciones y activar la
integración. En una cabecera con `contact_phone` el editor muestra que el CRM rellena el número.

**Cuenta** (Ajustes → Integraciones → Cabbity ERP): pegar la `ASSISTANT_SERVICE_KEY` del backend de
Cabbity y pulsar «Probar conexión» (`GET /assistant/tools`). `ok` = lista.

## 4. Vincular un número para la demo

Mientras no exista el vínculo automático (#1569), el número del contacto debe estar vinculado a un
usuario de Cabbity. El usuario genera un código `CAB-…` en Mi perfil y se confirma a mano:

```bash
curl -X POST https://api.cabbity.com/api/v1/assistant/link/confirm \
  -H "Authorization: Bearer $ASSISTANT_SERVICE_KEY" \
  -H "X-WhatsApp-Number: 18095551234" \
  -H "Content-Type: application/json" \
  -d '{"codigo":"CAB-XXXXXX"}'
```

El número va solo con dígitos, igual que lo envía el CRM (teléfono del contacto sin `+`).

## 5. Guion de la demo

Desde el WhatsApp del número vinculado:

| Escribe | El bot hace | Respuesta esperada |
|---|---|---|
| «¿Qué facturas le debe Ferretería Ozama?» | `buscar_cliente` → `facturas_pendientes` | Lista de facturas con saldo, vencimiento y total pendiente |
| «Mándame la E310000000123» | `enviar_pdf_factura` | Llega el PDF al chat y el bot lo confirma |
| «¿Cuánto hay en bancos?» | `consultar_saldos_bancarios` | Saldo por cuenta (exige contabilidad en el plan del ERP) |
| «¿Quién me debe más?» | `cuentas_por_cobrar` | Total, antigüedad y mayores deudores |
| «¿Qué le debo a proveedores?» | `cuentas_por_pagar` | Total, antigüedad y mayores saldos |
| «¿Cuánto cuesta el cable UTP?» | `buscar_producto` | Productos con precio e ITBIS |

El PDF llega antes que el texto del bot. Si el PDF no se puede enviar (sin cuota de mensajes, archivo
que no es PDF, ERP caído), el bot recibe `document_not_sent` y ofrece un humano.

## 6. Plantillas de WhatsApp «factura emitida»

`docs/integrations/cabbity-erp-templates.json` trae dos plantillas con header de documento, listas
para `POST /api/v1/templates`: `factura_emitida` y `documento_comercial_enviado` (categoría Utility,
idioma `es`). El PDF de muestra que Meta ve en el header lo sirve el propio CRM:
`https://crm.cabbity.com/ejemplos/factura-ejemplo.pdf` (`public/ejemplos/`, sin sesión).

Variables del cuerpo (orden fijado por la #1710; crecebit manda las cuatro):

| Variable | Contenido |
|---|---|
| `{{1}}` | nombre del cliente |
| `{{2}}` | nombre de la empresa emisora |
| `{{3}}` | etiqueta del documento («factura E31…», «cotización COT-…», «proforma PRO-…») |
| `{{4}}` | total con moneda («DOP 6,136.00») |

Crearlas (la clave necesita el permiso `templates:write`):

```bash
for i in 0 1; do
  jq ".templates[$i]" docs/integrations/cabbity-erp-templates.json |
  curl -X POST https://crm.cabbity.com/api/v1/templates \
    -H "Authorization: Bearer $CRM_API_KEY" \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: erp-template-$i" \
    -d @-
done
```

Quedan `PENDING` hasta que Meta las apruebe; no se pueden usar antes.

## 7. Errores del ERP que puede recibir el bot

Llegan al modelo como `http_error` con `remoteError`; la traducción a español natural es de la #1569.

| `error` | Cuándo | Qué debe hacer el bot |
|---|---|---|
| `numero_no_vinculado` | El número del contacto no está vinculado a un usuario | Explicar cómo vincularlo (Mi perfil) |
| `factura_no_encontrada` | `enviar_pdf_factura` con un número que no existe | Pedir el número otra vez |
| `insufficient_permission` | El usuario vinculado no tiene el permiso o el módulo | Decir que su usuario no tiene acceso a eso |
| `demasiadas_solicitudes` | Límite de llamadas del ERP | No reintentar ahora |

## 8. Fuera de alcance

- Escrituras (proformas, emisión), confirmación «SÍ», vínculo automático al recibir un código
  `CAB-…`, traducción de errores del ERP y traspaso a humano: **#1569**.
- Envío de la factura emitida desde crecebit al CRM (`POST /api/v1/messages` con estas plantillas):
  **#1710**.
- Otros tipos de documento: la descarga solo acepta `application/pdf`.
