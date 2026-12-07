# Demo: el CRM trabaja con Cabbity ERP

(Lecturas: #1712. Escrituras, vínculo y confirmación: #1569.)

El bot de IA del CRM consulta el ERP (crecebit) por function calling con el mismo motor de
integraciones que usa Cabbity Health. No hay cliente HTTP propio: solo una definición versionada en
`src/lib/integrations/catalogs/cabbity-erp.ts` (13 operaciones: 7 lecturas, `consultar_cuenta` y las escrituras de proformas y vínculo) y extensiones del motor:

- la cabecera `X-WhatsApp-Number` la rellena el CRM con el teléfono del contacto de la conversación
  (`auto: 'contact_phone'`); el modelo nunca la ve ni la puede mandar;
- `enviar_pdf_factura` devuelve un archivo: el CRM lo descarga con la clave de servicio y lo envía a
  la conversación como documento (`ai_policy.delivers_document`, solo `application/pdf`);
- las escrituras llevan además `X-WhatsApp-Message-Id` (wamid del entrante del turno,
  `auto: 'inbound_message_id'`) e `Idempotency-Key` (UUID por llamada); sin entrante del turno
  (playground, flow, automatización, borrador) la operación devuelve `not_enabled`;
- `crear_proforma` recibe `lineas` como `array` de objetos (parámetro `type: 'array'` con `items`);
- `emitir_proforma` declara `ai_policy.requires_confirmation` (ver §4b).

La API del ERP es la del asistente de WhatsApp de la #1567 (`Authorization: Bearer <clave>` +
`X-WhatsApp-Number`). Mientras la #1567 no esté desplegada, «Probar conexión» da 404.

Tras desplegar la #1569 hay que **recargar el catálogo** (§2): sin eso, producción sigue con las 7
lecturas.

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

## 4. Vincular un número

El usuario genera un código `CAB-XXXXXX` en Cabbity → Mi perfil → Vincular WhatsApp y lo envía al
número del bot («Vincular CAB-XXXXXX»). Cuando el texto del entrante casa
`/\bCAB-?[2-9A-HJ-NP-Z]{6}\b/i`, el CRM llama a `vincular_whatsapp` (`POST /assistant/link/confirm`) con la clave de servicio, **sin
pasar por el modelo**, y responde con el `mensaje` del ERP (o con su `message` si el código no vale:
`codigo_invalido`, `numero_ya_vinculado`, `whatsapp_ya_vinculado`). Solo ocurre cuando el bot responde
(si una persona tomó la conversación, el código lo ve ella) y solo si la cuenta tiene `cabbity-erp`
activa; si no, el mensaje sigue el camino normal. Sin vínculo, el ERP responde 401
`numero_no_vinculado` a cualquier herramienta.

## 4b. Proforma y emisión con confirmación

`crear_proforma` solo crea un borrador (`PRO-…`) y devuelve un resumen y un `token_confirmacion`; el
bot muestra el resumen y espera. `emitir_proforma` tiene tres cerrojos:

1. `requires_prior`: solo si `crear_proforma` o `preparar_emision` tuvieron éxito en un mensaje anterior;
2. `requires_confirmation`: el último mensaje del cliente debe ser exactamente `sí`, `confirmo`,
   `sí confirmo`, `sí emítela` o `emítela` (sin importar tildes, mayúsculas ni signos). «dale», «ok» o
   «sí pero…» NO emiten: el bot recibe `confirmation_required` y vuelve a pedir el «sí»;
3. el token de un solo uso del ERP, ligado a otro wamid.

El `proforma_id` solo se acepta si salió de `crear_proforma` o `preparar_emision` en la conversación.
El token viaja solo como argumento `token_confirmacion`; el CRM no lo guarda (`integration_calls` no
registra cuerpos). La clave de servicio se guarda cifrada (como las demás) y solo sale como
`Authorization: Bearer` desde el servidor.

**Prueba en local:** el ERP local no es https, así que hace falta un túnel https a crecebit y, en
`/platform` de dev, poner `base_url` de `cabbity-erp` = `https://<túnel>/api/v1` (recargar el catálogo
lo deja otra vez en `https://api.cabbity.com/api/v1`).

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
| «Hazle una proforma a Ferretería Ozama de 2 cemento» | `buscar_cliente`, `buscar_producto`, `crear_proforma` | Resumen `PRO-…` y «¿La emito…?» |
| «sí» | `emitir_proforma` | Factura emitida |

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

## 7. Errores del ERP

Los errores terminales cortan el turno (sin más vueltas del modelo) y responden con un texto fijo;
los demás vuelven al modelo con `error.code` y `error.message` para que explique o corrija.

| Categoría | Condición | Texto | Traspaso |
|---|---|---|---|
| permiso | 403 `insufficient_permission`, `forbidden` o cualquier 403 no listado abajo | «Tu usuario de Cabbity no tiene permiso para eso…» | sí |
| plan | `module_not_available`, `trial_expired`, `plan_gate_denied`, `plan_limit_exceeded` | «Tu plan de Cabbity no incluye esto o tu prueba terminó…» | sí |
| cuenta | `company_suspended`, `company_delinquent`, `company_archived`, `documents_readonly`, `company_context_required`, `no_company_context` | «Tu cuenta de Cabbity está limitada ahora mismo…» | sí |
| servicio | `timeout`, `unreachable`, `blocked`, `error`, `too_large`; 5xx; 401 distinto de `numero_no_vinculado` | «El sistema de Cabbity no responde en este momento…» | sí |
| sin vínculo | 401 `numero_no_vinculado` | «Este WhatsApp no está vinculado… Mi perfil → Vincular WhatsApp…» | no |
| límite | 429 / `demasiadas_solicitudes` | «Estoy recibiendo muchas consultas; intenta de nuevo en un minuto.» | no |

En un traspaso, el cliente recibe ese texto en lugar de `handoff_message`. Errores no terminales:
`no_encontrado`, `factura_no_encontrada`, `confirmacion_invalida`, `confirmacion_requerida`,
`proforma_no_emitible`, `emision_fallida`, `codigo_invalido`, `idempotency_*` y 422 de validación.

## 8. Fuera de alcance

- Elegir empresa con `X-Cabbity-Empresa`: el ERP actúa sobre la empresa del usuario vinculado.
- Emitir una proforma creada en la web (el catálogo no lista proformas).
- Envío de la factura emitida desde crecebit al CRM (`POST /api/v1/messages` con estas plantillas):
  **#1710**.
- Otros tipos de documento: la descarga solo acepta `application/pdf`.
