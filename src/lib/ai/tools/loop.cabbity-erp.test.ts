import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IntegrationCallResult } from '@/lib/integrations/execute';
import { CABBITY_ERP_CATALOG } from '@/lib/integrations/catalogs/cabbity-erp';
import { ERP_ERROR_TEXTS } from '@/lib/integrations/cabbity-erp-errors';

import { HANDOFF_SENTINEL } from '../defaults';
import type { ProviderToolResult } from '../providers/shared';
import type { AiConfig } from '../types';
import { __resetIdCacheForTests } from './ids';
import { runToolLoop } from './loop';
import { buildAiTools } from './schema';
import type { AiToolset, PriorEvidence, ToolCall } from './types';

// #1569 (R10, R17–R19, R22–R24): el bucle con el catálogo real de cabbity-erp,
// proveedor y ejecutor falseados.

const db = { tag: 'db' } as unknown as SupabaseClient;
const SLUG = 'cabbity-erp';
const config = {
  provider: 'gemini',
  model: 'm',
  apiKey: 'k',
  keySource: 'account',
} as AiConfig;

const tools = buildAiTools(
  CABBITY_ERP_CATALOG.operations.map((op) => ({
    integration: { slug: SLUG, name: 'Cabbity ERP', sortOrder: 1 },
    operation: {
      key: op.key,
      name: op.name,
      description: op.description,
      method: op.method,
      params: op.params,
      responseDescription: op.response_description,
      sortOrder: op.sort_order,
      aiPolicy: op.ai_policy ?? null,
    },
  })),
  { mode: 'auto_reply' }
);
const toolset: AiToolset = {
  tools,
  integrations: [
    { slug: SLUG, name: 'Cabbity ERP', instructions: null, timezone: null },
  ],
};
const nameOf = (key: string) => {
  const t = tools.find((x) => x.operationKey === key);
  if (!t) throw new Error(`no tool ${key}`);
  return t.name;
};
const call = (id: string, key: string, args: unknown): ToolCall => ({
  id,
  name: nameOf(key),
  args,
});
const round = (calls: ToolCall[], text = ''): ProviderToolResult => ({
  text,
  toolCalls: calls,
  usage: null,
  assistant: { calls: calls.map((c) => c.id) },
});

const PRIOR: PriorEvidence[] = [
  { integrationSlug: SLUG, operationKey: 'crear_proforma' },
];
const ok = (data: unknown): IntegrationCallResult => ({
  ok: true,
  status: 200,
  data,
  latencyMs: 1,
});
const httpError = (status: number, code: string): IntegrationCallResult => ({
  ok: false,
  outcome: 'http_error',
  status,
  latencyMs: 1,
  remoteError: { code, message: `msg ${code}`, field: null, requestId: null },
});

const execute = vi.fn();

function run(
  rounds: ProviderToolResult[],
  opts: { last?: string; evidence?: PriorEvidence[] } = {}
) {
  const seen: Record<string, unknown>[][] = [];
  const providerCalls = vi.fn();
  const done = runToolLoop(
    {
      config,
      systemPrompt: 'SYS',
      messages: [{ role: 'user', content: opts.last ?? 'hola' }],
      toolset,
      db,
      accountId: 'acct-A',
      priorEvidence: opts.evidence ?? PRIOR,
      conversationId: 'conv-1',
      inboundMessageId: 'msg-1',
    },
    {
      invalidate: () => {},
      execute,
      callProvider: async (_p, a) => {
        providerCalls();
        seen.push(a.steps.flatMap((s) => s.results.map((r) => r.payload)));
        const next = rounds.shift();
        if (!next) throw new Error('no more rounds');
        return next;
      },
    }
  );
  return { done, seen, providerCalls };
}

beforeEach(() => {
  __resetIdCacheForTests();
  execute.mockReset();
});

describe('terminal ERP errors cut the turn (R22, R23)', () => {
  it('403 insufficient_permission → handoff with the permission text, one provider call', async () => {
    execute.mockResolvedValue(httpError(403, 'insufficient_permission'));
    const { done, providerCalls } = run([
      round([call('c1', 'consultar_cuenta', {})]),
    ]);
    const r = await done;
    expect(r.text).toBe(HANDOFF_SENTINEL);
    expect(r.handoffNotice).toBe(ERP_ERROR_TEXTS.permiso);
    expect(providerCalls).toHaveBeenCalledTimes(1);
  });

  it('401 numero_no_vinculado → the link text, no sentinel, one ERP call', async () => {
    execute.mockResolvedValue(httpError(401, 'numero_no_vinculado'));
    const { done, providerCalls } = run([
      round([call('c1', 'consultar_cuenta', {})]),
    ]);
    const r = await done;
    expect(r.text).toBe(ERP_ERROR_TEXTS.sin_vinculo);
    expect(r.handoffNotice).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(providerCalls).toHaveBeenCalledTimes(1);
  });

  it('passes the inbound message id to the executor', async () => {
    execute.mockResolvedValue(ok({ data: {} }));
    await run([round([call('c1', 'consultar_cuenta', {})]), round([], 'listo')])
      .done;
    expect(execute.mock.calls[0][1]).toMatchObject({
      inboundMessageId: 'msg-1',
      conversationId: 'conv-1',
    });
  });
});

describe('non-terminal errors go back to the model (R24)', () => {
  it('404 no_encontrado → the model sees code and message and gets another round', async () => {
    execute.mockResolvedValue(httpError(404, 'no_encontrado'));
    const { done, seen } = run([
      round([call('c1', 'buscar_cliente', { texto: 'zzz' })]),
      round([], 'No encontré ese cliente.'),
    ]);
    const r = await done;
    expect(r.text).toBe('No encontré ese cliente.');
    expect(seen[1][0]).toMatchObject({
      ok: false,
      error: { code: 'no_encontrado', message: 'msg no_encontrado' },
    });
  });
});

describe('emitir_proforma guards (R10, R17, R19)', () => {
  const emit = (id: number) =>
    call('c2', 'emitir_proforma', { proforma_id: id, token_confirmacion: 't' });
  const create = call('c1', 'crear_proforma', {
    cliente_id: 31,
    lineas: [{ producto_id: 7, cantidad: 1 }],
  });
  const created = ok({
    data: { proforma_id: 812, token_confirmacion: 't' },
    mensaje: 'resumen',
  });

  it('«ok» as the last message → confirmation_required, emit not executed', async () => {
    execute.mockResolvedValueOnce(created);
    const { done, seen } = run(
      [round([create]), round([emit(812)]), round([], 'resumen')],
      { last: 'ok' }
    );
    await done;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][1].operationKey).toBe('crear_proforma');
    expect(seen[2][1]).toMatchObject({
      ok: false,
      outcome: 'confirmation_required',
    });
  });

  it('«Sí» with prior evidence and a known proforma → executed', async () => {
    execute
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce(ok({ data: { numero: 'FAC-1' } }));
    const { done } = run(
      [round([create]), round([emit(812)]), round([], 'Emitida')],
      { last: 'Sí' }
    );
    expect((await done).text).toBe('Emitida');
    expect(execute.mock.calls.map((c) => c[1].operationKey)).toEqual([
      'crear_proforma',
      'emitir_proforma',
    ]);
    expect(execute.mock.calls[1][1].params).toEqual({
      proforma_id: 812,
      token_confirmacion: 't',
    });
  });

  it('without crear_proforma/preparar_emision before → policy_requires_prior', async () => {
    const { done, seen } = run([round([emit(812)]), round([], 'x')], {
      last: 'Sí',
      evidence: [],
    });
    await done;
    expect(execute).not.toHaveBeenCalled();
    expect(seen[1][0]).toMatchObject({
      ok: false,
      outcome: 'policy_requires_prior',
    });
  });

  it('a proforma_id no tool returned → unverified_id', async () => {
    const { done, seen } = run([round([emit(999)]), round([], 'x')], {
      last: 'Sí',
    });
    await done;
    expect(execute).not.toHaveBeenCalled();
    expect(seen[1][0]).toMatchObject({ ok: false, outcome: 'unverified_id' });
  });
});
