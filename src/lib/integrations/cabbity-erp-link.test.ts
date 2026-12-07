import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { IntegrationCallResult } from './execute';
import { ERP_ERROR_TEXTS } from './cabbity-erp-errors';
import { confirmCabbityLink, matchCabbityLinkCode } from './cabbity-erp-link';

// #1569 (R11–R15): detección del código y confirmación contra el ERP.

describe('matchCabbityLinkCode (R11)', () => {
  it.each([
    ['CAB-7KQ2MX', 'CAB-7KQ2MX'],
    ['cab-7kq2mx', 'CAB-7KQ2MX'],
    ['CAB7KQ2MX', 'CAB7KQ2MX'],
    ['Vincular CAB-7KQ2MX', 'CAB-7KQ2MX'],
    ['hola cab-7kq2mx gracias', 'CAB-7KQ2MX'],
  ])('%j → %j', (text, code) => {
    expect(matchCabbityLinkCode(text)).toBe(code);
  });

  it.each([
    'CAB-1O0I23',
    'CAB-7KQ2M',
    'XCAB-7KQ2MX',
    'CAB-7KQ2MXY',
    'hola',
    '',
  ])('rejects %j', (text) => {
    expect(matchCabbityLinkCode(text)).toBeNull();
  });
});

describe('confirmCabbityLink (R12–R15)', () => {
  const db = {} as SupabaseClient;
  const input = {
    accountId: 'acct-A',
    conversationId: 'conv-1',
    inboundMessageId: 'msg-1',
    code: 'CAB-7KQ2MX',
  };
  const confirm = (res: IntegrationCallResult) => {
    const execute = vi.fn(async () => res);
    return {
      execute,
      done: confirmCabbityLink(db, input, { execute: execute as never }),
    };
  };
  const http = (
    status: number,
    code: string,
    message = 'm'
  ): IntegrationCallResult => ({
    ok: false,
    outcome: 'http_error',
    status,
    latencyMs: 1,
    remoteError: { code, message, field: null, requestId: null },
  });

  it('calls vincular_whatsapp with the code, as the AI source, on this conversation', async () => {
    const { execute, done } = confirm({
      ok: true,
      status: 201,
      data: {},
      latencyMs: 1,
    });
    await done;
    expect(execute).toHaveBeenCalledWith(db, {
      accountId: 'acct-A',
      integrationSlug: 'cabbity-erp',
      operationKey: 'vincular_whatsapp',
      params: { codigo: 'CAB-7KQ2MX' },
      source: 'ai',
      conversationId: 'conv-1',
      inboundMessageId: 'msg-1',
    });
  });

  it('201 → the ERP mensaje, no handoff', async () => {
    const { done } = confirm({
      ok: true,
      status: 201,
      data: { data: { usuario: 'Ana' }, mensaje: '¡Listo, Ana!' },
      latencyMs: 1,
    });
    expect(await done).toEqual({ text: '¡Listo, Ana!', handoff: false });
  });

  it('a mensaje with control characters or over 400 chars is sanitized', async () => {
    const { done } = confirm({
      ok: true,
      status: 201,
      data: { mensaje: `a\u0000b${'x'.repeat(500)}` },
      latencyMs: 1,
    });
    const r = await done;
    expect(r?.text).not.toMatch(/[\u0000-\u001f]/);
    expect(r?.text.length).toBeLessThanOrEqual(400);
  });

  it('201 without mensaje → fixed text', async () => {
    const { done } = confirm({ ok: true, status: 201, data: {}, latencyMs: 1 });
    expect((await done)?.text).toMatch(/vinculado/);
  });

  it.each([
    [422, 'codigo_invalido'],
    [409, 'numero_ya_vinculado'],
    [409, 'whatsapp_ya_vinculado'],
    [422, 'validation_error'],
  ])('%i %s → the ERP message, no handoff', async (status, code) => {
    const { done } = confirm(http(status, code, `msg ${code}`));
    expect(await done).toEqual({ text: `msg ${code}`, handoff: false });
  });

  it('503 → service text with handoff', async () => {
    const { done } = confirm(http(503, 'x'));
    expect(await done).toEqual({
      text: ERP_ERROR_TEXTS.servicio,
      handoff: true,
    });
  });

  it('429 → limit text, no handoff', async () => {
    const { done } = confirm(http(429, 'demasiadas_solicitudes'));
    expect(await done).toEqual({
      text: ERP_ERROR_TEXTS.limite,
      handoff: false,
    });
  });

  it('not_enabled → null (normal path)', async () => {
    const { done } = confirm({
      ok: false,
      outcome: 'not_enabled',
      status: null,
      latencyMs: 1,
    });
    expect(await done).toBeNull();
  });

  it('an error without a readable body → service text with handoff', async () => {
    const { done } = confirm({
      ok: false,
      outcome: 'http_error',
      status: 400,
      latencyMs: 1,
    });
    expect(await done).toEqual({
      text: ERP_ERROR_TEXTS.servicio,
      handoff: true,
    });
  });
});
