import { beforeEach, describe, expect, it, vi } from 'vitest';

// #1569 (R11–R16, R23): un entrante con código CAB-… se confirma contra el ERP
// sin llamar al modelo; el ERP caído hace traspaso con el texto de servicio.

const h = vi.hoisted(() => ({
  execute: vi.fn(),
  generateReply: vi.fn(),
  loadAiToolset: vi.fn(),
  logAiUsage: vi.fn(async () => {}),
  engineSendText: vi.fn(async (...args: unknown[]) => void args),
  retrieveKnowledge: vi.fn(async () => []),
  context: [{ role: 'user', content: 'Vincular CAB-7KQ2MX' }] as unknown[],
  handoffMessage: 'Genérico: te atiende una persona.' as string | null,
  updates: [] as unknown[],
  entitlements: {
    planId: 'pro',
    status: 'active',
    limits: {},
    features: ['ai_autoreply', 'integrations'],
    readOnly: false,
    trialEndsAt: null,
  },
  db: null as unknown,
}));

vi.mock('@/lib/integrations/execute', () => ({
  executeIntegrationOperation: h.execute,
}));
vi.mock('./tools/load', () => ({ loadAiToolset: h.loadAiToolset }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./usage', () => ({ logAiUsage: h.logAiUsage }));
vi.mock('./config', () => ({
  loadAiConfig: vi.fn(async () => ({
    provider: 'anthropic',
    model: 'm',
    apiKey: 'k',
    keySource: 'account',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffMode: 'queue',
    handoffAgentId: null,
    handoffMessage: h.handoffMessage,
    embeddingsApiKey: null,
    embeddingsProvider: 'openai',
  })),
}));
vi.mock('./context', () => ({
  buildConversationContext: vi.fn(async () => h.context),
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }));
vi.mock('@/lib/automations/reply-marker', () => ({
  claimInboundAutoReply: vi.fn(async () => true),
}));
vi.mock('@/lib/billing/service-cap', () => ({
  isAiPausedByServiceCap: vi.fn(async () => false),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { aiAutoReplyAccount: {} },
}));
vi.mock('@/lib/billing/enforce', () => ({
  assertWritable: vi.fn(async () => h.entitlements),
  assertPlanFeature: vi.fn(async () => h.entitlements),
  assertQuota: vi.fn(async () => {}),
  recordUsage: vi.fn(async () => {}),
}));
vi.mock('./admin-client', () => ({ supabaseAdmin: () => h.db }));

import { ERP_ERROR_TEXTS } from '@/lib/integrations/cabbity-erp-errors';

import { dispatchInboundToAiReply } from './auto-reply';

const ACCOUNT = 'acct-A';

function fakeDb() {
  return {
    from: (table: string) => {
      let updated = false;
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit', 'is', 'neq'])
        q[m] = () => q;
      q.update = (row: unknown) => {
        updated = true;
        h.updates.push(row);
        return q;
      };
      // the newer-inbound read (messages) finds nothing: the trigger is the latest
      q.maybeSingle = async () =>
        table === 'messages'
          ? { data: null, error: null }
          : {
              data: {
                status: 'open',
                assigned_agent_id: null,
                ai_autoreply_disabled: false,
                ai_reply_count: 0,
                whatsapp_config_id: null,
              },
              error: null,
            };
      q.then = (res: (v: unknown) => unknown) =>
        res({ data: updated ? [{ id: 'conv-1' }] : null, error: null });
      return q;
    },
    rpc: async () => ({ data: true, error: null }),
  };
}

const dispatch = () =>
  dispatchInboundToAiReply({
    accountId: ACCOUNT,
    conversationId: 'conv-1',
    contactId: 'contact-1',
    inboundMessageId: 'msg-1',
    configOwnerUserId: 'owner-1',
  });

const sent = () =>
  h.engineSendText.mock.calls.map((c) => (c[0] as { text: string }).text);

beforeEach(() => {
  vi.clearAllMocks();
  h.db = fakeDb();
  h.updates.length = 0;
  h.context = [{ role: 'user', content: 'Vincular CAB-7KQ2MX' }];
  h.handoffMessage = 'Genérico: te atiende una persona.';
  h.loadAiToolset.mockResolvedValue({ tools: [], integrations: [] });
  h.generateReply.mockResolvedValue({
    text: 'camino normal',
    handoff: false,
    usage: null,
  });
});

describe('link code in the inbound message', () => {
  it('confirms against the ERP, sends the ERP mensaje once and never calls the model (R11, R12, R16)', async () => {
    h.execute.mockResolvedValue({
      ok: true,
      status: 201,
      data: { mensaje: '¡Listo, Ana!' },
      latencyMs: 1,
    });
    await dispatch();
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0][1]).toMatchObject({
      accountId: ACCOUNT,
      integrationSlug: 'cabbity-erp',
      operationKey: 'vincular_whatsapp',
      params: { codigo: 'CAB-7KQ2MX' },
      conversationId: 'conv-1',
      inboundMessageId: 'msg-1',
    });
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.retrieveKnowledge).not.toHaveBeenCalled();
    expect(h.logAiUsage).not.toHaveBeenCalled();
    expect(sent()).toEqual(['¡Listo, Ana!']);
  });

  it('an ERP 422 codigo_invalido is answered with its message, no handoff (R13)', async () => {
    h.execute.mockResolvedValue({
      ok: false,
      outcome: 'http_error',
      status: 422,
      latencyMs: 1,
      remoteError: {
        code: 'codigo_invalido',
        message: 'Ese código no es válido o expiró.',
        field: null,
        requestId: null,
      },
    });
    await dispatch();
    expect(sent()).toEqual(['Ese código no es válido o expiró.']);
    expect(h.updates).toEqual([]);
  });

  it('an account without cabbity-erp follows the normal model path (R14)', async () => {
    h.execute.mockResolvedValue({
      ok: false,
      outcome: 'not_enabled',
      status: null,
      latencyMs: 1,
    });
    await dispatch();
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(['camino normal']);
  });

  it('ERP down → handoff and the service text replaces handoff_message (R15, R23)', async () => {
    h.execute.mockResolvedValue({
      ok: false,
      outcome: 'http_error',
      status: 503,
      latencyMs: 1,
    });
    await dispatch();
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({ ai_autoreply_disabled: true });
    expect(sent()).toEqual([ERP_ERROR_TEXTS.servicio]);
  });

  it('a message without a code never touches the ERP link', async () => {
    h.context = [{ role: 'user', content: 'hola' }];
    await dispatch();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.generateReply).toHaveBeenCalledTimes(1);
  });
});

describe('terminal ERP error from the tool loop (R23)', () => {
  it('uses handoffNotice instead of handoff_message', async () => {
    h.context = [{ role: 'user', content: 'cuánto me deben' }];
    h.generateReply.mockResolvedValue({
      text: '',
      handoff: true,
      usage: null,
      handoffNotice: ERP_ERROR_TEXTS.permiso,
    });
    await dispatch();
    expect(h.updates).toHaveLength(1);
    expect(sent()).toEqual([ERP_ERROR_TEXTS.permiso]);
  });
});
