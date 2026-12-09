import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AccountLockedError,
  FeatureNotAvailableError,
  QuotaExceededError,
} from '@/lib/billing/enforce';
import type { AiConfig } from './types';

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    /** Id of the customer's latest message; null = the trigger is the latest. */
    latestInboundId: null as string | null,
    /** Error the newer-inbound read resolves with. */
    latestInboundError: null as { message: string } | null,
    /** `inbound_auto_replies` (migration 051), keyed the way Postgres
     *  keys it: by message id alone. Pre-seed an entry to stand for "an
     *  automation already answered this inbound". */
    autoReplyClaims: new Map<string, Record<string, unknown>>(),
    /** Error the reservation upsert resolves with. */
    claimWriteError: null as { message: string } | null,
    claimUpserts: [] as Record<string, unknown>[],
    /** Tables the dispatch touched, to prove the account-wide automation
     *  lookup is gone for good. */
    tablesRead: [] as string[],
    claim: true as boolean,
    /** What `pick_available_agent` returns (null = nobody online). */
    pick: null as string | null,
    updatePayload: null as Record<string, unknown> | null,
    /** Error the conditional handoff UPDATE resolves with (supabase-js
     *  resolves `{ error }` instead of throwing). */
    updateError: null as { message: string } | null,
    /** How many UPDATEs were issued vs. how many matched a row — the
     *  difference is what the `ai_autoreply_disabled = false` predicate
     *  filters out. */
    updateAttempts: 0,
    updatesApplied: 0,
    conversationSelectFilters: [] as [string, unknown][],
    /** Columns the conversation read asked for, so a gate can't be
     *  quietly disarmed by dropping its column from the SELECT. */
    conversationSelectColumns: '' as string,
    conversationUpdateFilters: [] as [string, unknown][],
    rpcCalls: [] as { name: string; args: unknown }[],
    /** Error `increment_usage` resolves with (supabase-js style). */
    usageError: null as { message: string } | null,
    /** Make `increment_usage` throw instead of resolving, to prove the
     *  counter can never take down a reply that already went out. */
    usageThrows: false,
    /** `usage_counters.value` after the increment, per account+metric —
     *  the RPC returns the new total. */
    usage: new Map<string, number>(),
    /** p11.3: `accounts.service_cap_action` of the dispatching account. */
    serviceCapAction: 'warn' as string,
    /** p11.3: `subscriptions.meta_billing`. */
    metaBilling: 'direct' as string,
    /** p11.3: numbers of the account (id → is_default). */
    numbers: [] as { id: string; is_default: boolean }[],
    /** p11.3: rows `service_quota_usage` returns. */
    quotaRows: [] as Record<string, unknown>[],
    /** p11.3: error the quota RPC resolves with. */
    quotaError: null as { message: string } | null,
    /** p11.3: filters each service-cap read used, per table. */
    capFilters: [] as [string, string, unknown][],
  },
}));

// Fase 3 §4/§5: the entitlement gates. Only the DB-touching entry
// points are stubbed — `importOriginal` keeps the error classes real —
// so a test can drive each gate independently and still assert against
// the genuine `AccountLockedError` / `FeatureNotAvailableError` /
// `QuotaExceededError`.
const billing = vi.hoisted(() => {
  const entitlements = {
    planId: 'pro',
    status: 'active' as const,
    limits: {} as Record<string, number | null>,
    features: ['ai_autoreply'],
    readOnly: false,
    trialEndsAt: null,
  };
  return {
    entitlements,
    assertWritable: vi.fn(async () => entitlements),
    assertPlanFeature: vi.fn(async () => entitlements),
    assertQuota: vi.fn(async () => {}),
    recordUsage: vi.fn(async () => {}),
  };
});
vi.mock('@/lib/billing/enforce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/enforce')>()),
  assertWritable: billing.assertWritable,
  assertPlanFeature: billing.assertPlanFeature,
  assertQuota: billing.assertQuota,
  recordUsage: billing.recordUsage,
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }));
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      h.state.tablesRead.push(table);
      if (table === 'inbound_auto_replies') {
        // `.upsert(payload, { onConflict: 'message_id', ignoreDuplicates
        //  : true }).select()` — the row comes back only on a genuine
        // insert, which is how Postgres reports who won the reservation.
        return {
          upsert: (payload: Record<string, unknown>) => ({
            select: () => {
              h.state.claimUpserts.push(payload);
              if (h.state.claimWriteError) {
                return Promise.resolve({
                  data: null,
                  error: h.state.claimWriteError,
                });
              }
              const key = payload.message_id as string;
              if (h.state.autoReplyClaims.has(key)) {
                return Promise.resolve({ data: [], error: null });
              }
              h.state.autoReplyClaims.set(key, payload);
              return Promise.resolve({
                data: [{ message_id: key }],
                error: null,
              });
            },
          }),
        };
      }
      // p11.3 — the service-cap gate's reads. Each one records its
      // filters so a test can prove they are scoped to the account.
      if (
        table === 'accounts' ||
        table === 'subscriptions' ||
        table === 'whatsapp_config'
      ) {
        const filters: [string, unknown][] = [];
        const capChain = {
          select: () => capChain,
          eq: (column: string, value: unknown) => {
            h.state.capFilters.push([table, column, value]);
            filters.push([column, value]);
            return capChain;
          },
          order: () => capChain,
          limit: () =>
            Promise.resolve({ data: h.state.numbers.slice(0, 1), error: null }),
          maybeSingle: () => {
            const accountId = filters.find(
              ([c]) => c === 'id' || c === 'account_id'
            )?.[1];
            if (accountId === undefined) {
              return Promise.resolve({ data: null, error: null });
            }
            if (table === 'accounts') {
              return Promise.resolve({
                data: { service_cap_action: h.state.serviceCapAction },
                error: null,
              });
            }
            if (table === 'subscriptions') {
              return Promise.resolve({
                data: { meta_billing: h.state.metaBilling },
                error: null,
              });
            }
            const byId = filters.find(([c]) => c === 'id')?.[1];
            const wantDefault = filters.some(
              ([c, v]) => c === 'is_default' && v === true
            );
            const row = h.state.numbers.find((n) =>
              byId !== undefined
                ? n.id === byId
                : wantDefault
                  ? n.is_default
                  : true
            );
            return Promise.resolve({ data: row ?? null, error: null });
          },
        };
        return capChain;
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: () =>
            Promise.resolve({
              error: h.state.latestInboundError,
              data: h.state.latestInboundId
                ? { id: h.state.latestInboundId }
                : null,
            }),
        };
        return chain;
      }
      // conversations
      const selectChain = {
        eq: (column: string, value: unknown) => {
          h.state.conversationSelectFilters.push([column, value]);
          return selectChain;
        },
        maybeSingle: () => Promise.resolve({ data: h.state.conv, error: null }),
      };
      // `update(...).eq(...).select('id')` — PostgREST returns the rows
      // the UPDATE actually matched. Modelled faithfully (including the
      // conditional `ai_autoreply_disabled = false` predicate against the
      // shared conversation row) so two concurrent dispatches race here
      // the way they would in Postgres.
      const updateChain = (payload: Record<string, unknown>) => {
        const filters: [string, unknown][] = [];
        const chain = {
          eq: (column: string, value: unknown) => {
            h.state.conversationUpdateFilters.push([column, value]);
            filters.push([column, value]);
            return chain;
          },
          // `.is(column, null)`: matches only while the column is still null.
          is: (column: string, value: null) => {
            h.state.conversationUpdateFilters.push([column, value]);
            filters.push([`is:${column}`, value]);
            return chain;
          },
          neq: (column: string, value: unknown) => {
            h.state.conversationUpdateFilters.push([`neq:${column}`, value]);
            filters.push([`neq:${column}`, value]);
            return chain;
          },
          select: () => {
            if (h.state.updateError) {
              return Promise.resolve({
                data: null,
                error: h.state.updateError,
              });
            }
            const guarded = filters.some(
              ([column, value]) =>
                column === 'ai_autoreply_disabled' && value === false
            );
            if (guarded && h.state.conv?.ai_autoreply_disabled) {
              return Promise.resolve({ data: [], error: null }); // lost the race
            }
            const unassignedOnly = filters.some(
              ([column]) => column === 'is:assigned_agent_id'
            );
            if (unassignedOnly && h.state.conv?.assigned_agent_id) {
              return Promise.resolve({ data: [], error: null });
            }
            const notClosed = filters.some(
              ([column, value]) => column === 'neq:status' && value === 'closed'
            );
            if (notClosed && h.state.conv?.status === 'closed') {
              return Promise.resolve({ data: [], error: null });
            }
            h.state.updatePayload = payload;
            h.state.updatesApplied += 1;
            if (h.state.conv) h.state.conv = { ...h.state.conv, ...payload };
            return Promise.resolve({ data: [{ id: 'conv-1' }], error: null });
          },
        };
        return chain;
      };
      return {
        select: (columns: string) => {
          // The first read is the gate read (p16.4 re-reads before the claim).
          h.state.conversationSelectColumns ||= columns;
          return selectChain;
        },
        update: (payload: Record<string, unknown>) => {
          h.state.updateAttempts += 1;
          return updateChain(payload);
        },
      };
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args });
      if (name === 'pick_available_agent') {
        return Promise.resolve({ data: h.state.pick, error: null });
      }
      if (name === 'service_quota_usage') {
        if (h.state.quotaError) {
          return Promise.resolve({ data: null, error: h.state.quotaError });
        }
        return Promise.resolve({ data: h.state.quotaRows, error: null });
      }
      if (name === 'increment_usage') {
        // Migration 041: upsert keyed by (account_id, metric, period)
        // that returns the new total. Modelled per account so a leak
        // between tenants shows up as a count on the wrong key.
        if (h.state.usageThrows) throw new Error('network down');
        if (h.state.usageError) {
          return Promise.resolve({ data: null, error: h.state.usageError });
        }
        const a = args as {
          p_account_id: string;
          p_metric: string;
          p_delta: number;
        };
        const key = `${a.p_account_id}:${a.p_metric}`;
        const next = (h.state.usage.get(key) ?? 0) + a.p_delta;
        h.state.usage.set(key, next);
        return Promise.resolve({ data: next, error: null });
      }
      return Promise.resolve({ data: h.state.claim, error: null });
    },
  }),
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { dispatchInboundToAiReply } from './auto-reply';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  inboundMessageId: 'msg-1',
  configOwnerUserId: 'user-1',
};

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    keySource: 'account',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffMode: 'queue',
    handoffAgentId: null,
    handoffMessage: null,
    embeddingsApiKey: null,
    embeddingsProvider: 'openai',
    ...overrides,
  };
}

beforeEach(() => {
  // The per-account auto-reply throttle (30/min) lives in a module-level
  // map: without this reset the Nth test in the file starts hitting it
  // and the dispatch silently stops sending, which reads as an unrelated
  // failure. Reset it so each test starts from a clean window.
  __resetRateLimitForTests();
  h.state.conv = {
    status: 'open',
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  };
  h.state.latestInboundId = null;
  h.state.latestInboundError = null;
  h.state.autoReplyClaims = new Map();
  h.state.claimWriteError = null;
  h.state.claimUpserts = [];
  h.state.tablesRead = [];
  h.state.claim = true;
  h.state.pick = null;
  h.state.updatePayload = null;
  h.state.updateError = null;
  h.state.updateAttempts = 0;
  h.state.updatesApplied = 0;
  h.state.conversationSelectFilters = [];
  h.state.conversationSelectColumns = '';
  h.state.conversationUpdateFilters = [];
  h.state.rpcCalls = [];
  h.state.usageError = null;
  h.state.usageThrows = false;
  h.state.usage = new Map();
  h.state.serviceCapAction = 'warn';
  h.state.metaBilling = 'direct';
  h.state.numbers = [{ id: 'cfg-1', is_default: true }];
  h.state.quotaRows = [];
  h.state.quotaError = null;
  h.state.capFilters = [];
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hi' },
  ]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' });
  for (const fn of [
    billing.assertWritable,
    billing.assertPlanFeature,
    billing.assertQuota,
    billing.recordUsage,
  ]) {
    fn.mockClear();
  }
  billing.assertWritable.mockResolvedValue(billing.entitlements);
  billing.assertPlanFeature.mockResolvedValue(billing.entitlements);
  billing.assertQuota.mockResolvedValue(undefined);
  billing.recordUsage.mockResolvedValue(undefined);
});

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS);
    // The slot claim is now the only RPC the dispatch issues itself:
    // `ai_replies` is counted once, through `recordUsage` (f3.4), which
    // owns its own client. See the f1.5 + f3.4 block below.
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ]);
    expect(billing.recordUsage).toHaveBeenCalledExactlyOnceWith(
      'acct-1',
      'ai_replies',
      1
    );
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
  });

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.']);
    await dispatchInboundToAiReply(ARGS);
    expect(h.retrieveKnowledge).toHaveBeenCalled();
    const systemPrompt = h.generateReply.mock.calls[0][0]
      .systemPrompt as string;
    expect(systemPrompt).toContain('Returns accepted within 30 days.');
  });

  it('drops the reply when a newer customer message exists (no slot, no send)', async () => {
    h.state.latestInboundId = 'msg-2';
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_slot')).toBe(
      false
    );
  });

  it('fails open: still replies when the newer-inbound read errors', async () => {
    h.state.latestInboundId = 'msg-2';
    h.state.latestInboundError = { message: 'boom' };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('drops after generation if a newer message arrived meanwhile', async () => {
    h.generateReply.mockImplementationOnce(async () => {
      h.state.latestInboundId = 'msg-2';
      return { text: 'Hello!', handoff: false };
    });
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_slot')).toBe(
      false
    );
  });

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('stays quiet in a conversation an automation just closed', async () => {
    // A customer writing again re-opens the thread before the dispatch
    // runs (issue #409), so 'closed' here means something closed it after
    // this inbound landed — in practice a `close_conversation` step on a
    // "stop"/"unsubscribe" keyword, which sends nothing and therefore
    // takes no reservation. Without this gate the per-message guard let
    // the bot answer the customer who just asked to be left alone.
    h.state.conv = {
      status: 'closed',
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    // Bailed before the reservation, so the message stays free — nothing
    // else was going to answer it anyway.
    expect(h.state.claimUpserts).toEqual([]);
  });

  it('still replies in an open or pending thread', async () => {
    h.state.conv = { ...h.state.conv!, status: 'pending' };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalled();
  });

  it('reads the status column it gates on', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.conversationSelectColumns).toContain('status');
  });

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it.each([
    ['an agent is assigned', { assigned_agent_id: 'human-owner' }],
    ['an agent takes over', { ai_autoreply_disabled: true }],
    ['the thread is closed', { status: 'closed' }],
  ])(
    'p16.4 D2: sends nothing when %s while the model is generating',
    async (_label, change) => {
      h.generateReply.mockImplementation(async () => {
        h.state.conv = { ...h.state.conv, ...change };
        return { text: 'Hola, ¿en qué te ayudo?', handoff: false };
      });
      await dispatchInboundToAiReply(ARGS);
      expect(h.generateReply).toHaveBeenCalled();
      expect(h.state.rpcCalls.map((c) => c.name)).not.toContain(
        'claim_ai_reply_slot'
      );
      expect(h.engineSendText).not.toHaveBeenCalled();
    }
  );

  it('p16.4 D2: logs (ids only) when the reply is dropped after a tool ran', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    h.generateReply.mockImplementation(async () => {
      h.state.conv = { ...h.state.conv, assigned_agent_id: 'human-owner' };
      return {
        text: 'Listo, cancelé tu cita.',
        handoff: false,
        toolsUsed: [
          { integration: 'Health', operation: 'cancel_appointment', ok: true },
        ],
      };
    });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('reply dropped after tools ran'),
      'acct-1',
      'conv-1',
      ['cancel_appointment']
    );
    info.mockRestore();
  });

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send a reply on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    // No handoff message configured → nothing goes out, no slot claimed.
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.rpcCalls).toHaveLength(0);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off'
    );
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id');
  });

  it('fixed mode routes to the configured handoff agent', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMode: 'fixed', handoffAgentId: 'agent-7' })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    });
    // No presence lookup in fixed mode.
    expect(h.state.rpcCalls.map((c) => c.name)).not.toContain(
      'pick_available_agent'
    );
  });

  it('queue mode leaves the thread unassigned even if a stale agent is stored', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMode: 'queue', handoffAgentId: 'agent-7' })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id');
    expect(h.state.rpcCalls).toHaveLength(0);
  });

  it('auto mode assigns to the agent pick_available_agent returns, scoped to the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMode: 'auto' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    h.state.pick = 'agent-least-loaded';
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.rpcCalls).toEqual([
      { name: 'pick_available_agent', args: { p_account_id: 'acct-1' } },
    ]);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-least-loaded',
    });
  });

  it('auto mode with nobody online (NULL) behaves like queue and does not throw', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMode: 'auto' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    h.state.pick = null;
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'pick_available_agent',
    ]);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id');
  });

  it('never stomps an existing human assignment (auto mode, thread already owned)', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMode: 'auto' }));
    h.state.pick = 'agent-least-loaded';
    h.state.conv = {
      assigned_agent_id: 'human-owner',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    // A human owns the thread: the bot stands down entirely — no model
    // call, no pick, no write.
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.state.rpcCalls).toHaveLength(0);
    expect(h.state.updatePayload).toBeNull();
  });

  it('scopes the service-role conversation read and handoff write to its account', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMode: 'fixed', handoffAgentId: 'agent-7' })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.state.conversationSelectFilters).toEqual([
      ['id', 'conv-1'],
      ['account_id', 'acct-1'],
    ]);
    expect(h.state.conversationUpdateFilters).toEqual([
      ['id', 'conv-1'],
      ['account_id', 'acct-1'],
      // Concurrency guard, not tenancy — but it must not replace the
      // account filter.
      ['ai_autoreply_disabled', false],
      // p16.4 D2: never overwrite an assignment made during generation.
      ['assigned_agent_id', null],
      ['neq:status', 'closed'],
    ]);
  });

  it('p16.4 D2: does not hand off a thread closed while the model was generating', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        handoffMode: 'fixed',
        handoffAgentId: 'agent-7',
        handoffMessage: 'Un agente seguirá.',
      })
    );
    h.generateReply.mockImplementation(async () => {
      h.state.conv = { ...h.state.conv, status: 'closed' };
      return { text: '', handoff: true };
    });

    await dispatchInboundToAiReply(ARGS);

    expect(h.state.updatesApplied).toBe(0);
    expect(h.state.conv?.assigned_agent_id).toBeNull();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('p16.4 D2: does not stomp an agent assigned while the model was generating', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMode: 'fixed', handoffAgentId: 'agent-7' })
    );
    h.generateReply.mockImplementation(async () => {
      h.state.conv = { ...h.state.conv, assigned_agent_id: 'human-owner' };
      return { text: '', handoff: true };
    });

    await dispatchInboundToAiReply(ARGS);

    expect(h.state.conv?.assigned_agent_id).toBe('human-owner');
    expect(h.state.updatesApplied).toBe(0);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — handoff transition message (fase 1)', () => {
  const MSG =
    'Gracias por escribirnos. Un miembro de nuestro equipo continuará.';

  beforeEach(() => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
  });

  it('sends exactly one transition message, marked as AI-generated', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: MSG }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      text: MSG,
      aiGenerated: true,
    });
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
  });

  it('does not claim a reply slot nor count as an AI reply', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: MSG }));
    await dispatchInboundToAiReply(ARGS);
    const names = h.state.rpcCalls.map((c) => c.name);
    expect(names).not.toContain('claim_ai_reply_slot');
    expect(names).not.toContain('increment_usage');
  });

  it('sends nothing when the message is empty or whitespace, and still hands off', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: '   ' }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
  });

  it('leaves the conversation handed off and assigned when the send fails', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        handoffMessage: MSG,
        handoffMode: 'fixed',
        handoffAgentId: 'agent-7',
      })
    );
    h.engineSendText.mockRejectedValue(new Error('Meta 500'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    });
  });

  it('sends nothing when the handoff write fails (it would be re-sent on every inbound)', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: MSG }));
    h.state.updateError = { message: 'permission denied for conversations' };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let logged: unknown[][] = [];
    try {
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
      logged = errorSpy.mock.calls; // mockRestore() wipes them
    } finally {
      errorSpy.mockRestore();
    }
    expect(h.state.updateAttempts).toBe(1);
    expect(h.engineSendText).not.toHaveBeenCalled();
    // A lost UPDATE must be loud: it is what makes "the bot keeps
    // re-announcing the handoff" diagnosable.
    expect(logged.flat().join(' ')).toContain('handoff write failed');
  });

  it('sends exactly one notice when two inbounds hand off concurrently', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: MSG }));
    // Two DIFFERENT customer messages a second apart, so each takes its
    // own per-message reservation (fase 1 §4) and both really do reach
    // the handoff write — which is the race this test is about.
    await Promise.all([
      dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'msg-1' }),
      dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'msg-2' }),
    ]);
    // Both dispatches read `ai_autoreply_disabled = false` and both try
    // to write; the conditional UPDATE lets exactly one through, and only
    // the winner texts the customer.
    expect(h.state.updateAttempts).toBe(2);
    expect(h.state.updatesApplied).toBe(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });
});

/**
 * Fase 1, §4 — the guard is per message, not per account.
 *
 * What it replaced: "the account has ONE active `keyword_match` or
 * `new_message_received` automation → the bot is mute in every chat of
 * the company". One automation answering "opening hours" used to turn
 * the whole AI agent off, silently.
 */
describe('dispatchInboundToAiReply — per-message automation guard (fase 1)', () => {
  it('replies when no automation answered this message, even with active ones in the account', async () => {
    // Criterion 1. The account may be full of active keyword
    // automations; none of them answered THIS inbound, so the marker
    // table is empty and the bot talks. The old guard failed this by
    // construction — it never looked at the message.
    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' })
    );
    // And it is no longer decided by an account-wide census of
    // automations: that query is gone.
    expect(h.state.tablesRead).not.toContain('automations');
  });

  it('stays quiet when an automation already answered this message', async () => {
    // Criterion 2. The engine reserved the reply for msg-1 just before
    // sending, inside the same `after()` block, so our reservation loses.
    h.state.autoReplyClaims.set('msg-1', {
      message_id: 'msg-1',
      account_id: 'acct-1',
      responder: 'automation',
      automation_id: 'auto-9',
    });

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.rpcCalls).toHaveLength(0);
  });

  it('still replies to the NEXT message the automation did not answer', async () => {
    h.state.autoReplyClaims.set('msg-1', { responder: 'automation' });

    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();

    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'msg-2' });
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('sends exactly one automatic reply when the same inbound is dispatched twice', async () => {
    // Criterion 3. Two dispatches of the same message (a Meta redelivery
    // racing the first one) both pass the cheap gates; the primary key on
    // `inbound_auto_replies.message_id` lets exactly one through.
    await Promise.all([
      dispatchInboundToAiReply(ARGS),
      dispatchInboundToAiReply(ARGS),
    ]);

    expect(h.state.claimUpserts).toHaveLength(2);
    expect(h.state.autoReplyClaims.size).toBe(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('does not send the handoff notice either when it lost the reservation', async () => {
    // The transition message is a second automatic message about the same
    // inbound, so losing the reservation has to silence it too.
    h.state.autoReplyClaims.set('msg-1', { responder: 'automation' });
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: 'A human…' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.updateAttempts).toBe(0);
  });

  it('tags the reservation with the dispatch account (it is service-role, RLS does not apply)', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.claimUpserts).toEqual([
      {
        message_id: 'msg-1',
        account_id: 'acct-1',
        responder: 'ai',
        automation_id: null,
      },
    ]);
  });

  it('reserves nothing for a thread a human already owns', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.claimUpserts).toEqual([]);
  });

  it('fails closed when the reservation cannot be written', async () => {
    h.state.claimWriteError = { message: 'relation does not exist' };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await dispatchInboundToAiReply(ARGS);
    } finally {
      errorSpy.mockRestore();
    }
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

/**
 * Fase 1, f1.5 — the `ai_replies` usage counter (migration 041).
 *
 * Fase 0 §4 decided the metric starts counting in fase 1 even though no
 * limit is applied until fase 3, so the closed beta produces real
 * numbers to set the quotas with. Three things to prove: it counts a
 * delivered reply (and only after it is delivered), the f1.2 transition
 * message does not count, and nothing here refuses to send.
 */
describe('dispatchInboundToAiReply — ai_replies counter (f1.5 + f3.4)', () => {
  // Integración fase 3: f1.5 counted with a private `countAiReply` that
  // called `increment_usage` on this file's admin-client mock, and f3.4
  // counted the same metric with `recordUsage`. Keeping both billed each
  // reply twice, so `recordUsage` is the only survivor — it is the same
  // RPC, it is what the other f3.4 enforcement points use, and it is the
  // counter `assertQuota` reads. These tests moved to it and keep every
  // criterion f1.5 fixed: one count, after the send, per account, never
  // for the handoff notice.
  function usageCalls() {
    return billing.recordUsage.mock.calls;
  }
  /** Raw `increment_usage` seen by the dispatch's own admin client —
   *  must stay empty: a second counting path is exactly the bug this
   *  integration removed. */
  function rawIncrementCalls() {
    return h.state.rpcCalls.filter((c) => c.name === 'increment_usage');
  }

  it('counts one ai_reply for the account after a delivered reply', async () => {
    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(usageCalls()).toEqual([['acct-1', 'ai_replies', 1]]);
  });

  it('counts a delivered reply EXACTLY ONCE (no double counting)', async () => {
    // The regression this merge exists to prevent: f1.5's `countAiReply`
    // and f3.4's `recordUsage` both firing after the same send. One
    // counting path, one count — asserted on both paths at once.
    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(billing.recordUsage).toHaveBeenCalledTimes(1);
    expect(rawIncrementCalls()).toEqual([]);
  });

  it('counts AFTER the send, never before it', async () => {
    // Criterion 1 is about order, not just about the call existing:
    // counting first would bill a reply Meta then refused.
    let countedWhenSending = 0;
    h.engineSendText.mockImplementation(async () => {
      countedWhenSending = billing.recordUsage.mock.calls.length;
      return { whatsapp_message_id: 'm1' };
    });

    await dispatchInboundToAiReply(ARGS);

    expect(countedWhenSending).toBe(0);
    expect(billing.recordUsage).toHaveBeenCalledTimes(1);
    // The per-conversation slot claim still comes first, and it is the
    // only RPC the dispatch issues itself.
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_slot',
    ]);
  });

  it('does not count a reply the send rejected', async () => {
    h.engineSendText.mockRejectedValue(new Error('Meta 500'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(usageCalls()).toEqual([]);
  });

  it('does not count when the dispatch never sends (slot race lost)', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(usageCalls()).toEqual([]);
  });

  it('does not count when an automation already answered this inbound', async () => {
    h.state.autoReplyClaims.set('msg-1', { responder: 'automation' });
    await dispatchInboundToAiReply(ARGS);
    expect(usageCalls()).toEqual([]);
  });

  it('does not count the handoff transition message (f1.2)', async () => {
    // Criterion 2. The notice is an acknowledgement, not a reply: it
    // goes out, and the counter stays where it was.
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMessage: 'A human will take over.' })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(usageCalls()).toEqual([]);
  });

  it('counts against the account of the dispatch, never another tenant', async () => {
    // Service role bypasses RLS, so the account only exists as the
    // argument we pass. Two tenants replying must land on two keys.
    await dispatchInboundToAiReply(ARGS);
    await dispatchInboundToAiReply({
      ...ARGS,
      accountId: 'acct-2',
      conversationId: 'conv-2',
      inboundMessageId: 'msg-2',
    });

    expect(usageCalls()).toEqual([
      ['acct-1', 'ai_replies', 1],
      ['acct-2', 'ai_replies', 1],
    ]);
  });

  it('counts per account regardless of whose API key paid (keySource)', async () => {
    // f0.4: the platform key funding the call is cost attribution
    // (`ai_usage_log`); plan consumption is counted the same either way.
    h.loadAiConfig.mockResolvedValue(aiConfig({ keySource: 'platform' }));
    await dispatchInboundToAiReply(ARGS);
    expect(usageCalls()).toEqual([['acct-1', 'ai_replies', 1]]);
  });

  it('a counter failure never takes down a reply already delivered', async () => {
    // `recordUsage` swallows its own errors (covered in
    // `src/lib/billing/enforce.test.ts`); this fixes the outer contract:
    // even if it blew up, the dispatch resolves and the customer keeps
    // the message. An uncounted reply is an accounting bug, never a
    // delivery bug.
    billing.recordUsage.mockRejectedValue(new Error('permission denied'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('survives the counter throwing outright', async () => {
    billing.recordUsage.mockImplementation(() => {
      throw new Error('network down');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('the limit f1.5 left for f3.4 is now actually enforced', async () => {
    // f1.5 shipped with the opposite assertion — "counting must not
    // become a gate by accident" — because enforcement was still a
    // branch away. Fase 3 landed it: the allowance is checked, and it is
    // checked BEFORE the model call, so a refused reply costs no tokens.
    let quotaCheckedBeforeModel = false;
    h.generateReply.mockImplementation(async () => {
      quotaCheckedBeforeModel = billing.assertQuota.mock.calls.length > 0;
      return { text: 'Hello!', handoff: false };
    });

    await dispatchInboundToAiReply(ARGS);

    expect(quotaCheckedBeforeModel).toBe(true);
    expect(billing.assertQuota).toHaveBeenCalledWith('acct-1', 'ai_replies', 1);
  });
});

// ---------------------------------------------------------------------------
// Fase 3 §4 — `ai_replies` + the `ai_autoreply` feature, and §5's
// read-only ladder. All three gates are SILENT: this runs inside the
// webhook's `after()`, where there is nobody to answer with an error.
// The inbound message is already stored; only the outbound reply stops.
// ---------------------------------------------------------------------------
describe('dispatchInboundToAiReply — plan entitlements (fase 3 §4/§5)', () => {
  it('does not reply while the account is read-only', async () => {
    billing.assertWritable.mockRejectedValue(
      new AccountLockedError('suspended')
    );
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(billing.recordUsage).not.toHaveBeenCalled();
  });

  it('does not reply when the plan has no ai_autoreply', async () => {
    billing.assertPlanFeature.mockRejectedValue(
      new FeatureNotAvailableError('ai_autoreply')
    );
    await dispatchInboundToAiReply(ARGS);
    expect(billing.assertPlanFeature).toHaveBeenCalledWith(
      'acct-1',
      'ai_autoreply',
      billing.entitlements
    );
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('does not reply once the monthly ai_replies allowance is spent', async () => {
    billing.assertQuota.mockRejectedValue(
      new QuotaExceededError('ai_replies', 3000, 3000)
    );
    await dispatchInboundToAiReply(ARGS);
    expect(billing.assertQuota).toHaveBeenCalledWith('acct-1', 'ai_replies', 1);
    // The provider is never called either: an allowance check that let
    // the tokens be spent anyway would protect nothing.
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('gates the account of the inbound, not some other one', async () => {
    await dispatchInboundToAiReply({ ...ARGS, accountId: 'acct-other' });
    expect(billing.assertWritable).toHaveBeenCalledWith('acct-other');
    expect(billing.assertQuota).toHaveBeenCalledWith(
      'acct-other',
      'ai_replies',
      1
    );
    expect(billing.recordUsage).toHaveBeenCalledWith(
      'acct-other',
      'ai_replies',
      1
    );
  });

  it('counts one ai_reply after the send, and only after', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalled();
    expect(billing.recordUsage).toHaveBeenCalledWith('acct-1', 'ai_replies', 1);
    expect(billing.recordUsage).toHaveBeenCalledTimes(1);
  });

  it('counts a reply paid for with the PLATFORM key exactly the same', async () => {
    // f0.4 — `keySource` decides whose key paid the provider. The
    // metric counts replies, not tokens, so both sources are billable.
    h.loadAiConfig.mockResolvedValue(aiConfig({ keySource: 'platform' }));
    await dispatchInboundToAiReply(ARGS);
    expect(billing.recordUsage).toHaveBeenCalledWith('acct-1', 'ai_replies', 1);
  });

  it('does not count the handoff transition — it is not a reply', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(billing.recordUsage).not.toHaveBeenCalled();
  });

  it('does not count when the per-conversation slot claim loses the race', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    expect(billing.recordUsage).not.toHaveBeenCalled();
  });

  it('does not count when the send itself throws', async () => {
    h.engineSendText.mockRejectedValue(new Error('Meta refused'));
    await dispatchInboundToAiReply(ARGS);
    expect(billing.recordUsage).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — free service quota (p11.3)', () => {
  const exhausted = () => {
    h.state.serviceCapAction = 'pause_ai';
    h.state.quotaRows = [
      { whatsapp_config_id: 'cfg-1', used: 1000, billable: 2 },
    ];
  };

  it('reads the conversation number with the gate columns', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.conversationSelectColumns).toContain('whatsapp_config_id');
  });

  it('pause_ai + exhausted number: no reservation, no model, no send, no usage (R9)', async () => {
    exhausted();
    h.state.conv = { ...h.state.conv, whatsapp_config_id: 'cfg-1' };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.claimUpserts).toEqual([]);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(billing.recordUsage).not.toHaveBeenCalled();
    // The pause is not sticky: the conversation is not touched.
    expect(h.state.updateAttempts).toBe(0);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('acct-1'));
    info.mockRestore();
  });

  it('pause_ai + exhausted default number with a NULL-sealed thread also pauses (R12)', async () => {
    exhausted();
    h.state.conv = { ...h.state.conv, whatsapp_config_id: null };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('every service-cap read is scoped to the dispatching account (CP3)', async () => {
    exhausted();
    h.state.conv = { ...h.state.conv, whatsapp_config_id: 'cfg-1' };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    info.mockRestore();
    expect(
      h.state.capFilters.filter(
        ([t, c]) =>
          (t === 'accounts' && c === 'id') ||
          ((t === 'subscriptions' || t === 'whatsapp_config') &&
            c === 'account_id')
      )
    ).toEqual(
      expect.arrayContaining([
        ['accounts', 'id', 'acct-1'],
        ['subscriptions', 'account_id', 'acct-1'],
        ['whatsapp_config', 'account_id', 'acct-1'],
      ])
    );
    const quota = h.state.rpcCalls.find(
      (c) => c.name === 'service_quota_usage'
    );
    expect((quota?.args as { p_account_id: string }).p_account_id).toBe(
      'acct-1'
    );
  });

  it('warn: replies as today and never asks for the count (R10)', async () => {
    h.state.serviceCapAction = 'warn';
    h.state.quotaRows = [
      { whatsapp_config_id: 'cfg-1', used: 5000, billable: 4000 },
    ];
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
    expect(h.state.rpcCalls.some((c) => c.name === 'service_quota_usage')).toBe(
      false
    );
  });

  it('managed account: replies as today and never asks for the count (R10, A6)', async () => {
    exhausted();
    h.state.metaBilling = 'managed';
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
    expect(h.state.rpcCalls.some((c) => c.name === 'service_quota_usage')).toBe(
      false
    );
  });

  it('pause_ai with the number under the free tier: replies (R10)', async () => {
    h.state.serviceCapAction = 'pause_ai';
    h.state.quotaRows = [
      { whatsapp_config_id: 'cfg-1', used: 999, billable: 0 },
    ];
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
  });

  it('pause_ai with no number to resolve: replies (R10)', async () => {
    exhausted();
    h.state.numbers = [];
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
  });

  it('the count failing fails open: the reply goes out (R11)', async () => {
    exhausted();
    h.state.quotaError = { message: 'boom' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
    expect(billing.recordUsage).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[service-cap]'),
      expect.anything()
    );
    warn.mockRestore();
  });
});

describe('dispatchInboundToAiReply — un solo envío por turno (p11.4)', () => {
  const sends = () => h.engineSendText.mock.calls.length;

  it('R1 normal reply: exactly one send', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
  });

  it('R1 handoff with a notice: exactly one send (the notice)', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMessage: 'Te paso con una persona.' })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Te paso con una persona.'
    );
  });

  it('R1 handoff with partial model text: only the notice goes out', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMessage: 'Te paso con una persona.' })
    );
    h.generateReply.mockResolvedValue({
      text: 'Creo que el precio es…',
      handoff: true,
    });
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Te paso con una persona.'
    );
  });

  it('R1 empty model text: at most the notice, never a reply', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: false });
    await dispatchInboundToAiReply(ARGS); // handoffMessage null → nothing
    expect(sends()).toBe(0);
  });

  it('R1 empty handoff notice: zero sends', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: '   ' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(0);
  });

  it('R2 several paragraphs go out as ONE message with line breaks intact', async () => {
    const text = 'Hola.\n\nPrecio: 10.\n\nGracias.';
    h.generateReply.mockResolvedValue({ text, handoff: false });
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
    expect(h.engineSendText.mock.calls[0][0].text).toBe(text);
  });

  it('R3 a 6,000-char reply is truncated to one message and warned without the text', async () => {
    const text = 'palabra '.repeat(750); // 6000 chars
    h.generateReply.mockResolvedValue({ text, handoff: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent.length).toBeLessThanOrEqual(4096);
    expect(sent.endsWith('…')).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      '[ai auto-reply] reply truncated to the WhatsApp limit',
      { conversationId: 'conv-1', originalLength: 5999 }
    );
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('palabra');
    }
    warn.mockRestore();
  });

  it('R3 an over-long handoff notice is truncated too', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ handoffMessage: 'x'.repeat(5000) })
    );
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dispatchInboundToAiReply(ARGS);
    expect(sends()).toBe(1);
    expect(
      (h.engineSendText.mock.calls[0][0].text as string).length
    ).toBeLessThanOrEqual(4096);
    warn.mockRestore();
  });

  it('R4 the same inboundMessageId twice: one model call, one send', async () => {
    await dispatchInboundToAiReply(ARGS);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(sends()).toBe(1);
  });

  for (const message of [
    'Meta API error: (#100) Invalid parameter',
    'sent to Meta but DB insert failed',
  ]) {
    it(`R5 send throws («${message}»): no retry, no notice, no ai_replies`, async () => {
      h.loadAiConfig.mockResolvedValue(
        aiConfig({ handoffMessage: 'Te paso con una persona.' })
      );
      h.engineSendText.mockRejectedValue(new Error(message));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined();
      expect(sends()).toBe(1);
      expect(billing.recordUsage).not.toHaveBeenCalled();
      err.mockRestore();
    });
  }
});

describe('dispatchInboundToAiReply — resuming after a hand-off', () => {
  const NOTICE =
    'Gracias por escribirnos. Un miembro de nuestro equipo le estara contactando lo mas pronto posible.';

  it('hides its own earlier hand-off notice from the model and tells it to resume', async () => {
    // The production loop: the bot handed off, an agent pressed "Resume
    // AI" (flag cleared, count reset), and the customer wrote «Hola».
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: NOTICE }));
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Si, me gustaría agendar' },
      { role: 'assistant', content: NOTICE },
      { role: 'user', content: 'Hola' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    const call = h.generateReply.mock.calls[0][0] as {
      systemPrompt: string;
      messages: { role: string; content: string }[];
    };
    expect(call.messages).toEqual([
      { role: 'user', content: 'Si, me gustaría agendar' },
      { role: 'user', content: 'Hola' },
    ]);
    expect(call.systemPrompt).toMatch(/returned the thread to you/);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('does not claim a resume on a thread that was never handed off', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: NOTICE }));
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Hola' },
      { role: 'assistant', content: '¡Hola! ¿En qué podemos ayudarle?' },
      { role: 'user', content: 'Qué seguros aceptan?' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    const call = h.generateReply.mock.calls[0][0] as {
      systemPrompt: string;
      messages: unknown[];
    };
    expect(call.messages).toHaveLength(3);
    expect(call.systemPrompt).not.toMatch(/returned the thread to you/);
  });

  it('the hand-off summary quotes the customer, never the stripped notice', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffMessage: NOTICE }));
    h.buildConversationContext.mockResolvedValue([
      { role: 'assistant', content: NOTICE },
      { role: 'user', content: 'Cuales doctores me pueden ayudar?' },
    ]);
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'Cuales doctores me pueden ayudar?'
    );
  });
});
