// ============================================================
// Catálogo de Cabbity ERP (#1712): la integración y sus 7 lecturas, para
// que el bot de IA del CRM consulte el ERP (crecebit) por function calling.
//
// Contrato: la API del asistente de WhatsApp de la #1567
// (`Authorization: Bearer <ASSISTANT_SERVICE_KEY>` + `X-WhatsApp-Number`,
// respuestas `{data, mensaje}`). Las `key` son los nombres de ruta
// `assistant.<tool>` de esa API. Solo lecturas: las escrituras, la
// confirmación «SÍ» y la traducción de errores las añade la #1569 a ESTE
// archivo (reutilizando `WHATSAPP_NUMBER`).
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
    outputs: [out('clientes', 'data', 'array', 'Clientes encontrados')],
    response_description:
      'data[] {id, nombre, rnc}. Usa id como cliente_id en facturas_pendientes. Si hay varios, pide al usuario que elija.',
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
        description: 'Id del cliente (data[].id de buscar_cliente).',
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
    outputs: [out('cuentas', 'data', 'array', 'Saldos por cuenta')],
    response_description: 'data[] {nombre, moneda, saldo}.',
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
      out('principales', 'data.top', 'array', 'Mayores deudores'),
    ],
    response_description:
      'data.summary; data.aging; data.top[] {numero, cliente, saldo, moneda, dias_vencida}.',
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
      out('principales', 'data.top', 'array', 'Mayores saldos'),
    ],
    response_description:
      'data.summary; data.aging; data.top[] {numero, proveedor, saldo, moneda, dias_vencida}.',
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
    outputs: [out('productos', 'data', 'array', 'Productos encontrados')],
    response_description: 'data[] {id, nombre, precio, moneda, itbis}.',
    is_active: true,
  },
];

export const CABBITY_ERP_CATALOG: IntegrationCatalogDefinition = {
  integration: {
    slug: 'cabbity-erp',
    name: 'Cabbity ERP',
    description:
      'Facturación de una empresa en Cabbity: clientes, productos, facturas pendientes, PDF de facturas, saldos bancarios y cuentas por cobrar/pagar. Solo responde a números de WhatsApp vinculados a un usuario de Cabbity.',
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
