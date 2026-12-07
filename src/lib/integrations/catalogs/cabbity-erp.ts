// ============================================================
// Catálogo de Cabbity ERP (#1712 lecturas, #1569 escrituras): la integración
// y sus 13 operaciones, para que el bot de IA del CRM use el ERP (crecebit)
// por function calling.
//
// Contrato: la API del asistente de WhatsApp de la #1567
// (`Authorization: Bearer <ASSISTANT_SERVICE_KEY>` + `X-WhatsApp-Number`,
// respuestas `{data, mensaje}`). Las `key` son los nombres de ruta
// `assistant.<tool>` de esa API. Las escrituras llevan además
// `X-WhatsApp-Message-Id` (wamid del entrante) e `Idempotency-Key`; emitir exige
// la confirmación «SÍ» (`requires_confirmation`). `vincular_whatsapp` es
// `hidden`: lo dispara el CRM al ver un código `CAB-…`, nunca el modelo.
//
// `X-WhatsApp-Number` es `auto: 'contact_phone'`: el ejecutor lo rellena con
// el teléfono del contacto de la conversación; el modelo nunca lo ve.
//
// Ejecutable por Node 24 sin alias: solo `import type` y rutas `.ts`.
// La clave de servicio nunca aparece aquí: la pega cada cuenta en Ajustes.
// ============================================================

import type { OperationOutput, OperationParam } from '../types.ts';
import type {
  CatalogOperation,
  IntegrationCatalogDefinition,
} from './definition.ts';

function out(
  name: string,
  path: string,
  type: OperationOutput['type'],
  description: string
): OperationOutput {
  return { name, path, type, description };
}

/** El CRM la rellena con el número del contacto; nadie más la manda. */
const WHATSAPP_NUMBER: OperationParam = {
  name: 'X-WhatsApp-Number',
  in: 'header',
  type: 'string',
  required: true,
  auto: 'contact_phone',
  description: 'Número del contacto de la conversación; lo pone el CRM.',
};

const MESSAGE_ID: OperationParam = {
  name: 'X-WhatsApp-Message-Id',
  in: 'header',
  type: 'string',
  required: true,
  auto: 'inbound_message_id',
  description: 'wamid del mensaje del cliente; lo pone el CRM.',
};

const IDEMPOTENCY: OperationParam = {
  name: 'Idempotency-Key',
  in: 'header',
  type: 'string',
  required: true,
  auto: 'uuid',
  description: 'Clave de idempotencia; la pone el CRM.',
};

const WRITE_HEADERS = [WHATSAPP_NUMBER, MESSAGE_ID, IDEMPOTENCY];

const PROFORMA_ID: OperationParam = {
  name: 'proforma_id',
  in: 'path',
  type: 'integer',
  required: true,
  description:
    'Id de la proforma (proforma_id devuelto por crear_proforma o preparar_emision).',
};

const PROFORMA_IDS = {
  proforma_id: ['crear_proforma.proforma_id', 'preparar_emision.proforma_id'],
};

const TEXTO = (what: string): OperationParam => ({
  name: 'texto',
  in: 'query',
  type: 'string',
  required: true,
  description: what,
});

const OPERATIONS: Omit<CatalogOperation, 'sort_order'>[] = [
  {
    key: 'buscar_cliente',
    name: 'Buscar cliente',
    description:
      'Busca un cliente de la empresa por nombre o RNC. Úsala cuando el usuario mencione un cliente y necesites su id para otra consulta (p. ej. facturas_pendientes). Pregunta el nombre o RNC si no lo dio.',
    method: 'GET',
    path: '/assistant/contacts',
    params: [
      WHATSAPP_NUMBER,
      TEXTO('Nombre (o parte del nombre) o RNC del cliente.'),
    ],
    outputs: [
      out('clientes', 'data.contactos', 'array', 'Clientes encontrados'),
    ],
    response_description:
      'data.contactos[] {id, nombre, rnc}. Usa id como cliente_id en facturas_pendientes. Si hay varios, pide al usuario que elija.',
    is_active: true,
  },
  {
    key: 'facturas_pendientes',
    name: 'Facturas pendientes de un cliente',
    description:
      'Facturas con saldo pendiente de un cliente. Exige un cliente_id devuelto por buscar_cliente en esta conversación; nunca lo inventes.',
    method: 'GET',
    path: '/assistant/contacts/{cliente_id}/pending-invoices',
    params: [
      WHATSAPP_NUMBER,
      {
        name: 'cliente_id',
        in: 'path',
        type: 'integer',
        required: true,
        description: 'Id del cliente (data.contactos[].id de buscar_cliente).',
      },
    ],
    outputs: [
      out('facturas', 'data.facturas', 'array', 'Facturas pendientes'),
      out(
        'total_pendiente',
        'data.total_pendiente',
        'number',
        'Suma de los saldos pendientes'
      ),
    ],
    response_description:
      'data.facturas[] {numero, fecha, vence, total, saldo, moneda, dias_vencida}; data.total_pendiente; data.hay_mas (hay más facturas que las listadas).',
    is_active: true,
    ai_policy: { ids: { cliente_id: ['buscar_cliente'] } },
  },
  {
    key: 'enviar_pdf_factura',
    name: 'Enviar el PDF de una factura',
    description:
      'Envía al chat el PDF de una factura por su número (p. ej. E310000000123). El sistema adjunta el archivo a la conversación: no inventes enlaces ni pegues URLs. Pide el número de factura si no lo dio.',
    method: 'GET',
    path: '/assistant/invoices/pdf',
    params: [
      WHATSAPP_NUMBER,
      {
        name: 'numero',
        in: 'query',
        type: 'string',
        required: true,
        description: 'Número de la factura (eNCF o número interno).',
      },
    ],
    outputs: [],
    response_description:
      'Si el PDF se envió al chat: {documento_enviado: true, nombre_archivo}. Si no: error document_not_sent; díselo al usuario y ofrece un humano.',
    is_active: true,
    ai_policy: {
      delivers_document: {
        url: 'data.archivo_url',
        filename: 'data.nombre_archivo',
        caption: 'data.leyenda',
      },
    },
  },
  {
    key: 'consultar_saldos_bancarios',
    name: 'Saldos bancarios',
    description:
      'Saldo actual de cada cuenta bancaria de la empresa. Úsala cuando pregunten cuánto hay en bancos o en una cuenta. Exige el módulo de contabilidad y permiso en el ERP.',
    method: 'GET',
    path: '/assistant/balances',
    params: [WHATSAPP_NUMBER],
    outputs: [out('cuentas', 'data.cuentas', 'array', 'Saldos por cuenta')],
    response_description: 'data.cuentas[] {nombre, moneda, saldo}.',
    is_active: true,
  },
  {
    key: 'cuentas_por_cobrar',
    name: 'Cuentas por cobrar',
    description:
      'Resumen de lo que los clientes le deben a la empresa: total, antigüedad y los mayores deudores. Úsala cuando pregunten quién debe o cuánto se tiene por cobrar.',
    method: 'GET',
    path: '/assistant/receivables',
    params: [WHATSAPP_NUMBER],
    outputs: [
      out('resumen', 'data.summary', 'object', 'Totales por moneda'),
      out('antiguedad', 'data.aging', 'object', 'Antigüedad de la deuda'),
      out('mayores', 'data.mayores', 'array', 'Mayores deudores'),
    ],
    response_description:
      'data.summary; data.aging; data.mayores[] {numero, cliente, saldo, moneda, dias_vencida}.',
    is_active: true,
  },
  {
    key: 'cuentas_por_pagar',
    name: 'Cuentas por pagar',
    description:
      'Resumen de lo que la empresa debe a sus proveedores: total, antigüedad y los mayores saldos. Úsala cuando pregunten qué se debe o qué vence por pagar.',
    method: 'GET',
    path: '/assistant/payables',
    params: [WHATSAPP_NUMBER],
    outputs: [
      out('resumen', 'data.summary', 'object', 'Totales por moneda'),
      out('antiguedad', 'data.aging', 'object', 'Antigüedad de la deuda'),
      out('mayores', 'data.mayores', 'array', 'Mayores saldos'),
    ],
    response_description:
      'data.summary; data.aging; data.mayores[] {numero, proveedor, saldo, moneda, dias_vencida}.',
    is_active: true,
  },
  {
    key: 'buscar_producto',
    name: 'Buscar producto',
    description:
      'Busca productos o servicios del catálogo de la empresa por nombre o código. Úsala cuando pregunten por un precio o si se vende algo.',
    method: 'GET',
    path: '/assistant/items',
    params: [
      WHATSAPP_NUMBER,
      TEXTO('Nombre (o parte del nombre) o código del producto.'),
    ],
    outputs: [
      out('productos', 'data.productos', 'array', 'Productos encontrados'),
    ],
    response_description:
      'data.productos[] {id, nombre, precio, moneda, itbis}.',
    is_active: true,
  },
  {
    key: 'consultar_cuenta',
    name: 'Consultar cuenta',
    description:
      'Dice con qué usuario y empresa de Cabbity está vinculado este WhatsApp. Úsala cuando pregunten quién es el usuario, su rol o su empresa.',
    method: 'GET',
    path: '/assistant/session',
    params: [WHATSAPP_NUMBER],
    outputs: [out('usuario', 'data.usuario', 'string', 'Nombre del usuario')],
    response_description:
      'data {usuario, rol, empresas[] {id, nombre, rnc, activa}}.',
    is_active: true,
  },
  {
    key: 'crear_proforma',
    name: 'Crear proforma',
    description:
      'Crea una proforma en borrador para un cliente. NO emite ninguna factura: muestra al usuario el `mensaje` del resultado (el resumen) y espera su «sí» en OTRO mensaje. Exige un cliente_id devuelto por buscar_cliente; usa buscar_producto para los producto_id. Una línea lleva producto_id, o descripcion y precio.',
    method: 'POST',
    path: '/assistant/proformas',
    params: [
      ...WRITE_HEADERS,
      {
        name: 'cliente_id',
        in: 'body',
        type: 'integer',
        required: true,
        description: 'Id del cliente (data.contactos[].id de buscar_cliente).',
      },
      {
        name: 'lineas',
        in: 'body',
        type: 'array',
        required: true,
        description: 'De 1 a 50 líneas de la proforma.',
        items: [
          {
            name: 'producto_id',
            in: 'body',
            type: 'integer',
            required: false,
            description:
              'Id del producto (data.productos[].id de buscar_producto).',
          },
          {
            name: 'descripcion',
            in: 'body',
            type: 'string',
            required: false,
            description: 'Texto de la línea cuando no hay producto_id.',
          },
          {
            name: 'cantidad',
            in: 'body',
            type: 'number',
            required: true,
            description: 'Cantidad.',
          },
          {
            name: 'precio',
            in: 'body',
            type: 'number',
            required: false,
            description: 'Precio unitario; si falta se usa el del producto.',
          },
        ],
      },
      {
        name: 'tipo_pago',
        in: 'body',
        type: 'string',
        required: false,
        description: 'Contado o crédito.',
        enum: ['contado', 'credito'],
      },
      {
        name: 'vence',
        in: 'body',
        type: 'string',
        required: false,
        description: 'Fecha de vencimiento (AAAA-MM-DD).',
      },
      {
        name: 'notas',
        in: 'body',
        type: 'string',
        required: false,
        description: 'Notas de la proforma.',
      },
    ],
    outputs: [
      out('proforma_id', 'data.proforma_id', 'integer', 'Id de la proforma'),
      out('token', 'data.token_confirmacion', 'string', 'Token para emitir'),
    ],
    response_description:
      'data {proforma_id, numero, cliente, lineas[], subtotal, itbis, total, moneda, token_confirmacion, expira_en}; mensaje = resumen con la pregunta de confirmación. Enséñale el mensaje al usuario y espera su «sí».',
    is_active: true,
  },
  {
    key: 'preparar_emision',
    name: 'Preparar la emisión de una proforma',
    description:
      'Genera un token de confirmación nuevo para una proforma de esta conversación (p. ej. si el anterior caducó). NO emite; muestra el resumen y espera el «sí» del usuario.',
    method: 'POST',
    path: '/assistant/proformas/{proforma_id}/confirmation',
    params: [...WRITE_HEADERS, PROFORMA_ID],
    outputs: [
      out('proforma_id', 'data.proforma_id', 'integer', 'Id de la proforma'),
      out('token', 'data.token_confirmacion', 'string', 'Token para emitir'),
    ],
    response_description:
      'Igual que crear_proforma: resumen, token_confirmacion y expira_en.',
    is_active: true,
    ai_policy: { ids: PROFORMA_IDS },
  },
  {
    key: 'emitir_proforma',
    name: 'Emitir una proforma como factura',
    description:
      'Emite la proforma como factura. SOLO después de que el usuario respondió «sí» a tu resumen en un mensaje posterior; usa el token_confirmacion del resultado de crear_proforma o preparar_emision, copiado tal cual.',
    method: 'POST',
    path: '/assistant/proformas/{proforma_id}/emit',
    params: [
      ...WRITE_HEADERS,
      PROFORMA_ID,
      {
        name: 'token_confirmacion',
        in: 'body',
        type: 'string',
        required: true,
        description:
          'token_confirmacion devuelto por crear_proforma o preparar_emision.',
      },
      {
        name: 'tipo_comprobante',
        in: 'body',
        type: 'string',
        required: false,
        description: 'Tipo de comprobante; si falta, el ERP elige el habitual.',
        enum: [
          'B01',
          'B02',
          'B14',
          'B15',
          'B16',
          'E31',
          'E32',
          'E44',
          'E45',
          'E46',
        ],
      },
    ],
    outputs: [],
    response_description:
      'data {numero, ncf, total, moneda, estado_ecf}; mensaje = confirmación de la factura emitida.',
    is_active: true,
    ai_policy: {
      ids: PROFORMA_IDS,
      requires_prior: [['crear_proforma', 'preparar_emision']],
      requires_confirmation: true,
    },
  },
  {
    key: 'desvincular_whatsapp',
    name: 'Desvincular este WhatsApp',
    description:
      'Desvincula este WhatsApp del usuario de Cabbity. Úsala solo si el usuario lo pide de forma expresa.',
    method: 'POST',
    path: '/assistant/link/unlink',
    params: WRITE_HEADERS,
    outputs: [],
    response_description: 'mensaje = confirmación de la desvinculación.',
    is_active: true,
  },
  {
    key: 'vincular_whatsapp',
    name: 'Vincular este WhatsApp',
    description:
      'Confirma el código de vínculo CAB-XXXXXX. Lo dispara el CRM al recibir el código; nunca se ofrece al modelo.',
    method: 'POST',
    path: '/assistant/link/confirm',
    params: [
      ...WRITE_HEADERS,
      {
        name: 'codigo',
        in: 'body',
        type: 'string',
        required: true,
        description: 'Código de vínculo, p. ej. CAB-7KQ2MX.',
      },
    ],
    outputs: [],
    response_description: 'data {usuario, empresa}; mensaje = bienvenida.',
    is_active: true,
    ai_policy: { hidden: true },
  },
];

export const CABBITY_ERP_CATALOG: IntegrationCatalogDefinition = {
  integration: {
    slug: 'cabbity-erp',
    name: 'Cabbity ERP',
    description:
      'Facturación de una empresa en Cabbity: clientes, productos, facturas pendientes, PDF de facturas, saldos bancarios, cuentas por cobrar/pagar, proformas y su emisión con confirmación del usuario. Solo responde a números de WhatsApp vinculados a un usuario de Cabbity.',
    logo_url: null,
    base_url: 'https://api.cabbity.com/api/v1',
    auth_scheme: 'bearer',
    auth_header_name: null,
    credential_help:
      'Pega la clave de servicio del asistente de Cabbity (ASSISTANT_SERVICE_KEY del backend). Solo responden los números de WhatsApp que un usuario vinculó desde Mi perfil.',
    test_path: '/assistant/tools',
    sort_order: 10,
  },
  operations: OPERATIONS.map((op, i) => ({ ...op, sort_order: (i + 1) * 10 })),
};
