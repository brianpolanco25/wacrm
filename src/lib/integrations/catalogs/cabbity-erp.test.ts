import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseTemplateInput } from '@/lib/api/v1/templates';
import { validateTemplatePayload } from '@/lib/whatsapp/template-validators';

import {
  validateIntegrationInput,
  validateOperationInput,
} from '../catalog-validate';
import { buildIntegrationRequest, isWithinBase } from '../request';
import { CABBITY_ERP_CATALOG } from './cabbity-erp';
import { INTEGRATION_CATALOGS } from './index';

// #1712 (R1–R5, R17–R21): la definición del catálogo, las plantillas, el PDF
// de muestra y la guía.

const { integration, operations } = CABBITY_ERP_CATALOG;
const op = (key: string) => {
  const found = operations.find((o) => o.key === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');

describe('definition (R1–R5)', () => {
  it('is registered under its slug', () => {
    expect(INTEGRATION_CATALOGS['cabbity-erp']).toBe(CABBITY_ERP_CATALOG);
  });

  it('the integration and every operation pass the panel validators in create mode', () => {
    expect(validateIntegrationInput(integration, 'create').ok).toBe(true);
    for (const o of operations) {
      const r = validateOperationInput(o, 'create');
      expect(r.ok, `${o.key}: ${r.ok ? '' : r.error}`).toBe(true);
    }
  });

  it('connection settings', () => {
    expect(integration).toMatchObject({
      slug: 'cabbity-erp',
      auth_scheme: 'bearer',
      test_path: '/assistant/tools',
      base_url: 'https://api.cabbity.com/api/v1',
    });
    expect(integration.credential_help).toContain('ASSISTANT_SERVICE_KEY');
  });

  it('exactly the 13 operations (7 reads + session + 5 writes), mapped to the #1567 paths', () => {
    expect(operations.map((o) => [o.key, o.method, o.path])).toEqual([
      ['buscar_cliente', 'GET', '/assistant/contacts'],
      [
        'facturas_pendientes',
        'GET',
        '/assistant/contacts/{cliente_id}/pending-invoices',
      ],
      ['enviar_pdf_factura', 'GET', '/assistant/invoices/pdf'],
      ['consultar_saldos_bancarios', 'GET', '/assistant/balances'],
      ['cuentas_por_cobrar', 'GET', '/assistant/receivables'],
      ['cuentas_por_pagar', 'GET', '/assistant/payables'],
      ['buscar_producto', 'GET', '/assistant/items'],
      ['consultar_cuenta', 'GET', '/assistant/session'],
      ['crear_proforma', 'POST', '/assistant/proformas'],
      [
        'preparar_emision',
        'POST',
        '/assistant/proformas/{proforma_id}/confirmation',
      ],
      ['emitir_proforma', 'POST', '/assistant/proformas/{proforma_id}/emit'],
      ['desvincular_whatsapp', 'POST', '/assistant/link/unlink'],
      ['vincular_whatsapp', 'POST', '/assistant/link/confirm'],
    ]);
    expect(operations.every((o) => o.is_active)).toBe(true);
  });

  it('every operation carries X-WhatsApp-Number as auto: contact_phone', () => {
    for (const o of operations) {
      expect(
        o.params.find((p) => p.name === 'X-WhatsApp-Number')
      ).toMatchObject({ in: 'header', auto: 'contact_phone' });
    }
  });

  it('the five POSTs carry the wamid and idempotency headers as auto (R7)', () => {
    const posts = operations.filter((o) => o.method === 'POST');
    expect(posts).toHaveLength(5);
    for (const o of posts) {
      expect(
        o.params.find((p) => p.name === 'X-WhatsApp-Message-Id')
      ).toMatchObject({ in: 'header', auto: 'inbound_message_id' });
      expect(o.params.find((p) => p.name === 'Idempotency-Key')).toMatchObject({
        in: 'header',
        auto: 'uuid',
      });
    }
    for (const o of operations.filter((o) => o.method === 'GET')) {
      expect(o.params.some((p) => p.name === 'Idempotency-Key')).toBe(false);
    }
  });

  it('read outputs describe the real ERP shape (R1)', () => {
    const paths = (k: string) => op(k).outputs.map((o) => o.path);
    expect(paths('buscar_cliente')).toEqual(['data.contactos']);
    expect(paths('buscar_producto')).toEqual(['data.productos']);
    expect(paths('consultar_saldos_bancarios')).toEqual(['data.cuentas']);
    for (const k of ['cuentas_por_cobrar', 'cuentas_por_pagar']) {
      expect(paths(k)).toEqual(['data.summary', 'data.aging', 'data.mayores']);
      expect(op(k).response_description).toContain('data.mayores[]');
    }
    expect(op('buscar_cliente').response_description).toContain(
      'data.contactos[]'
    );
  });

  it('crear_proforma takes cliente_id, lineas (array of items), tipo_pago, vence, notas (R3)', () => {
    const p = op('crear_proforma').params.filter((x) => x.in === 'body');
    expect(p.map((x) => [x.name, x.type, x.required])).toEqual([
      ['cliente_id', 'integer', true],
      ['lineas', 'array', true],
      ['tipo_pago', 'string', false],
      ['vence', 'string', false],
      ['notas', 'string', false],
    ]);
    expect(p[1].items?.map((i) => [i.name, i.type, i.required])).toEqual([
      ['producto_id', 'integer', false],
      ['descripcion', 'string', false],
      ['cantidad', 'number', true],
      ['precio', 'number', false],
    ]);
    expect(p[2].enum).toEqual(['contado', 'credito']);
    expect(op('crear_proforma').description).toMatch(/NO emite/);
  });

  it('emitir_proforma: token, comprobante enum, prior, confirmation and ids (R4, R10, R17, R18)', () => {
    const e = op('emitir_proforma');
    expect(e.params.find((p) => p.name === 'token_confirmacion')).toMatchObject(
      { in: 'body', required: true }
    );
    expect(e.params.find((p) => p.name === 'tipo_comprobante')?.enum).toEqual([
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
    ]);
    expect(e.ai_policy?.requires_prior).toEqual([
      ['crear_proforma', 'preparar_emision'],
    ]);
    expect(e.ai_policy?.requires_confirmation).toBe(true);
    const ids = {
      proforma_id: [
        'crear_proforma.proforma_id',
        'preparar_emision.proforma_id',
      ],
    };
    expect(e.ai_policy?.ids).toEqual(ids);
    expect(op('preparar_emision').ai_policy?.ids).toEqual(ids);
  });

  it('vincular_whatsapp is hidden and takes codigo; desvincular is offered (R5, R6)', () => {
    expect(op('vincular_whatsapp').ai_policy?.hidden).toBe(true);
    expect(
      op('vincular_whatsapp').params.find((p) => p.name === 'codigo')
    ).toMatchObject({ in: 'body', required: true });
    expect(op('desvincular_whatsapp').ai_policy?.hidden).toBeUndefined();
  });

  it('policies: protected client id and PDF delivery', () => {
    expect(op('facturas_pendientes').ai_policy?.ids?.cliente_id).toEqual([
      'buscar_cliente',
    ]);
    expect(op('enviar_pdf_factura').ai_policy?.delivers_document?.url).toBe(
      'data.archivo_url'
    );
  });

  it('descriptions tell when to use them and what to ask first (R5)', () => {
    expect(op('facturas_pendientes').description).toMatch(/buscar_cliente/);
    expect(op('enviar_pdf_factura').description).toMatch(/no inventes/i);
  });

  it('each request built with the phone stays inside base_url', () => {
    for (const o of operations) {
      const values: Record<string, string | number> = {};
      for (const p of o.params) {
        if (p.in === 'header') continue;
        values[p.name] = p.type === 'integer' ? 7 : 'x';
      }
      const r = buildIntegrationRequest(integration, o, values, {
        contactPhone: '18095551234',
      });
      expect('blocked' in r).toBe(false);
      if (!('blocked' in r)) {
        expect(isWithinBase(integration.base_url, r.url)).toBe(true);
        expect(r.headers['X-WhatsApp-Number']).toBe('18095551234');
      }
    }
  });
});

describe('templates (R17–R19)', () => {
  const { templates } = JSON.parse(
    read('docs/integrations/cabbity-erp-templates.json')
  ) as { templates: Record<string, unknown>[] };

  it('exactly the two templates', () => {
    expect(templates.map((t) => t.name)).toEqual([
      'factura_emitida',
      'documento_comercial_enviado',
    ]);
  });

  it.each([0, 1])('template %i is valid with 4 body variables', (i) => {
    const t = templates[i];
    expect(t).toMatchObject({
      category: 'Utility',
      language: 'es',
      header_type: 'document',
      header_media_url: 'https://crm.cabbity.com/ejemplos/factura-ejemplo.pdf',
    });
    const payload = parseTemplateInput(t);
    expect(validateTemplatePayload(payload).bodyVarCount).toBe(4);
  });
});

describe('sample PDF (R17b)', () => {
  const rel = 'public/ejemplos/factura-ejemplo.pdf';
  it('exists, starts with %PDF- and weighs at most 100 KB', () => {
    expect(existsSync(`${ROOT}${rel}`)).toBe(true);
    expect(read(rel).startsWith('%PDF-')).toBe(true);
    expect(statSync(`${ROOT}${rel}`).size).toBeLessThanOrEqual(100 * 1024);
  });

  it('the middleware matcher skips /ejemplos/', () => {
    const mw = readFileSync(`${ROOT}src/middleware.ts`, 'utf8');
    expect(mw).toMatch(/favicon\.ico\|ejemplos\//);
  });
});

describe('guide (R20, R21)', () => {
  const guide = read('docs/integrations/cabbity-erp.md');
  it.each([
    'scripts/integrations-bootstrap-catalog.ts cabbity-erp',
    'ASSISTANT_SERVICE_KEY',
    '/assistant/link/confirm',
    'POST /api/v1/templates',
    'factura_emitida',
    'documento_comercial_enviado',
    'numero_no_vinculado',
    'factura_no_encontrada',
    'insufficient_permission',
    'demasiadas_solicitudes',
    '#1569',
    '#1710',
  ])('mentions %s', (needle) => {
    expect(guide).toContain(needle);
  });

  it('the variable order is documented', () => {
    expect(guide).toMatch(/\{\{1\}\}[^\n]*cliente/);
    expect(guide).toMatch(/\{\{4\}\}[^\n]*total/);
  });
});
