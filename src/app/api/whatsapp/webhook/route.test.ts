import { describe, it, expect, vi, beforeEach } from 'vitest';

// Shared, hoisted state the module mocks close over. Reset per test.
const h = vi.hoisted(() => ({
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToFlows: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  state: {
    // Result the message upsert's .select() resolves to. A genuine insert
    // returns the row; a replayed delivery conflicts and returns [].
    messageUpsertResult: [{ id: 'msg-1' }] as { id: string }[],
    priorCustomerMsgCount: 0,
    /** Row `lookupInternalIdByMetaId` resolves for a `context.id`. */
    replyContextParent: null as { id: string } | null,
    conversation: {
      id: 'conv-1',
      unread_count: 0,
      account_id: 'acc-1',
      // The number this thread runs on (migration 053).
      whatsapp_config_id: 'cfg-pn-1',
    },
    /** Updates written to `conversations` — the seal of fase 4 §1. */
    conversationUpdates: [] as Record<string, unknown>[],
    /** Filtros de cada update de `conversations`, en el mismo orden. */
    conversationUpdateFilters: [] as [string, string, unknown][][],
    /** Error con el que responde el update del punto de entrada (p11.6). */
    entryPointUpdateError: null as { message: string } | null,
    /** Excepción que lanza el update del punto de entrada (p11.6). */
    entryPointUpdateThrows: null as Error | null,
    upsertCalls: [] as { row: Record<string, unknown>; options: unknown }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
    /** Error con el que responde `record_message_charge` (075), si alguno. */
    chargeRpcError: null as { message: string } | null,
    afterCallbacks: [] as (() => Promise<void> | void)[],
    automationStarted: 0,
    automationCompleted: 0,
    /** `automationCompleted` as it stood when the AI dispatch was
     *  called — the ordering of §4, pinned. Null if it never ran. */
    automationsCompletedAtAiDispatch: null as number | null,
    /** whatsapp_config.mirror_inbound_media for the matched row (#466). */
    mirrorInboundMedia: true as boolean | undefined,
    /** whatsapp_config.meta_payment_status for the matched row (p11.1). */
    metaPaymentStatus: null as string | null,
    /** Objects the inbound-media mirror pushed into chat-media. */
    storageUploads: [] as {
      bucket: string;
      path: string;
      options: { contentType?: string };
    }[],
    /** Error the next storage upload resolves with, if any. */
    storageUploadError: null as { message: string } | null,
    /** Every `.from(table)` call, so a test can assert a table was NOT read. */
    fromCalls: [] as string[],
    /** Plaintext verify tokens the GET loop "decrypts" from whatsapp_config. */
    configVerifyTokens: ['tenant-verify-token'] as string[],
    /** Every write against whatsapp_config. The GET must never make one. */
    configWrites: [] as string[],
    /** Contacto que `findExistingContact` (teléfono) resuelve. */
    contactByPhone: {
      id: 'contact-1',
      name: 'Ada',
      phone: '15551230000',
    } as Record<string, unknown> | null,
    /** Contacto que `findContactByWaUserId` (BSUID) resuelve. */
    contactByWaUserId: null as Record<string, unknown> | null,
    /** Filas insertadas en `contacts`. */
    contactInserts: [] as Record<string, unknown>[],
    /** Parches escritos en `contacts`, con sus filtros. */
    contactUpdates: [] as {
      values: Record<string, unknown>;
      filters: Record<string, unknown>;
    }[],
    /** Filas que el casado de estados encuentra por `wamid`. */
    statusMessageRows: [] as Record<string, unknown>[],
    /** Filas de `broadcast_recipients` que encuentra por `wamid`. */
    statusRecipientRows: [] as Record<string, unknown>[],
    /** Actualizaciones escritas sobre `broadcast_recipients`. */
    recipientUpdates: [] as {
      values: Record<string, unknown>;
      id: unknown;
      filters: Record<string, unknown>;
    }[],
    /** Estado actual simulado de la fila de `messages` (null = no simula). */
    messageCurrentStatus: null as string | null,
    /** `decrypt` del access_token lanza (clave rotada, fila corrupta). */
    decryptThrows: false,
    /** Actualizaciones escritas sobre `messages` (estado de entrega). */
    messageStatusUpdates: [] as {
      values: Record<string, unknown>;
      ids: unknown;
    }[],
    /** Rewrites of an original row by an edit / revoke (n15.6). */
    messageRewrites: [] as {
      values: Record<string, unknown>;
      filters: Record<string, unknown>;
    }[],
    /** Rows the rewrite's `.select('id')` returns ([] = original not found). */
    messageRewriteResult: [{ id: 'orig-1' }] as { id: string }[],
    /** Filters/limits the GET's verify-token query applied. */
    configVerifyQuery: null as {
      notNull: boolean;
      limit: number | null;
    } | null,
  },
}));

// #1651: the coexistence handlers, the platform signature result and the
// rejected-delivery diagnostic, so the routing can be asserted alone.
const coex = vi.hoisted(() => ({
  platformSignatureOk: { value: true },
  verifyTenantAppSignature: vi.fn(async () => false),
  logRejectedDelivery: vi.fn(async () => {}),
  handleCoexistenceChange: vi.fn(async () => ({ batchIds: [] as string[] })),
  handleAccountUpdate: vi.fn(async () => {}),
  drainCoexistenceBatches: vi.fn(async () => ({
    processed: 0,
    completed: 0,
    pending: 0,
    failed: 0,
  })),
}));
vi.mock('@/lib/whatsapp/tenant-app-secret', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/whatsapp/tenant-app-secret')
  >()),
  verifyTenantAppSignature: coex.verifyTenantAppSignature,
}));
vi.mock('@/lib/whatsapp/webhook-diagnostics', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/whatsapp/webhook-diagnostics')
  >()),
  logRejectedDelivery: coex.logRejectedDelivery,
}));
vi.mock('@/lib/whatsapp/coexistence-webhook', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/whatsapp/coexistence-webhook')
  >()),
  handleCoexistenceChange: coex.handleCoexistenceChange,
  handleAccountUpdate: coex.handleAccountUpdate,
}));
vi.mock('@/lib/whatsapp/coexistence-batches', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/whatsapp/coexistence-batches')
  >()),
  drainCoexistenceBatches: coex.drainCoexistenceBatches,
}));

// CP11: every billing gate, wired so it explodes if the storing path
// ever touches it. See the describe block at the end of this file.
const billingGates = vi.hoisted(() => ({
  assertWritable: vi.fn(async () => {}),
  assertQuota: vi.fn(async () => {}),
  assertPlanFeature: vi.fn(async () => {}),
  getEntitlements: vi.fn(async () => {}),
  recordUsage: vi.fn(async () => {}),
}));
vi.mock('@/lib/billing/enforce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/enforce')>()),
  assertWritable: billingGates.assertWritable,
  assertQuota: billingGates.assertQuota,
  assertPlanFeature: billingGates.assertPlanFeature,
  getEntitlements: billingGates.getEntitlements,
  recordUsage: billingGates.recordUsage,
}));

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.state.afterCallbacks.push(cb);
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, init }),
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      h.state.fromCalls.push(table);
      switch (table) {
        case 'whatsapp_config': {
          // Two chains land here: the POST path's select().eq() by
          // phone_number_id, and the GET verification loop's bare
          // select() over every row. The select result is therefore a
          // promise (the loop awaits it directly) that also carries `eq`.
          // One row per phone_number_id, with a distinct `id`: post-053
          // the webhook seals that id onto the conversation, and two
          // numbers of the SAME account have to be told apart.
          const byPhone = (_col: string, phoneNumberId: string) =>
            Promise.resolve({
              // 'pn-none' is a number nobody owns (#1651, R19).
              data:
                phoneNumberId === 'pn-none'
                  ? []
                  : [
                      {
                        id: `cfg-${phoneNumberId}`,
                        account_id: 'acc-1',
                        user_id: 'user-1',
                        phone_number_id: phoneNumberId,
                        access_token: 'enc',
                        mirror_inbound_media: h.state.mirrorInboundMedia,
                        meta_payment_status: h.state.metaPaymentStatus,
                      },
                    ],
              error: null,
            });
          const all = Promise.resolve({
            data: h.state.configVerifyTokens.map((token, i) => ({
              id: `cfg-${i}`,
              verify_token: `enc:${token}`,
            })),
            error: null,
          });
          // The GET loop's chain post-f4.1:
          // `.select().not('verify_token','is',null).limit(n)`.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const listChain: any = Object.assign(all, { eq: byPhone });
          listChain.not = (column: string) => {
            h.state.configVerifyQuery = {
              notNull: column === 'verify_token',
              limit: h.state.configVerifyQuery?.limit ?? null,
            };
            return listChain;
          };
          listChain.limit = (n: number) => {
            h.state.configVerifyQuery = {
              notNull: h.state.configVerifyQuery?.notNull ?? false,
              limit: n,
            };
            return listChain;
          };
          return {
            select: () => listChain,
            update: () => {
              h.state.configWrites.push('update');
              return { eq: () => Promise.resolve({ error: null }) };
            },
          };
        }
        case 'conversations':
          // findOrCreateConversation: select().eq().eq().order().limit()
          // and, post-053, update().eq().eq() to re-seal the number.
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: [h.state.conversation],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
            // update().eq().eq() (sello del número, 053) y, desde p11.6,
            // update().eq('id').eq('account_id').is|eq('entry_point_at').
            update: (row: Record<string, unknown>) => {
              h.state.conversationUpdates.push(row);
              const filters: [string, string, unknown][] = [];
              h.state.conversationUpdateFilters.push(filters);
              const isEntryPoint = 'entry_point_source' in row;
              const chain = {
                eq: (column: string, value: unknown) => {
                  filters.push(['eq', column, value]);
                  return chain;
                },
                is: (column: string, value: unknown) => {
                  filters.push(['is', column, value]);
                  return chain;
                },
                then: (
                  resolve: (r: unknown) => unknown,
                  reject: (e: unknown) => unknown
                ) => {
                  if (isEntryPoint && h.state.entryPointUpdateThrows) {
                    return reject(h.state.entryPointUpdateThrows);
                  }
                  return resolve({
                    error: isEntryPoint ? h.state.entryPointUpdateError : null,
                  });
                },
              };
              return chain;
            },
          };
        case 'contacts':
          // findOrCreateContact: insert().select().single() y el parche
          // update().eq('id').eq('account_id') de `patchContact`.
          return {
            insert: (row: Record<string, unknown>) => {
              h.state.contactInserts.push(row);
              return {
                select: () => ({
                  single: () =>
                    Promise.resolve({
                      data: { id: 'contact-new', ...row },
                      error: null,
                    }),
                }),
              };
            },
            update: (values: Record<string, unknown>) => {
              const filters: Record<string, unknown> = {};
              const chain = {
                eq: (column: string, value: unknown) => {
                  filters[column] = value;
                  return chain;
                },
                then: (resolve: (r: unknown) => unknown) =>
                  resolve({ error: null }),
              };
              h.state.contactUpdates.push({ values, filters });
              return chain;
            },
          };
        case 'broadcast_recipients': {
          // Dos cadenas: flagBroadcastReplyIfAny
          // (select().eq().eq().in().order().limit()) y el casado de
          // estados (select().eq().eq() sobre el wamid + la cuenta).
          const statusChain: Record<string, unknown> = {};
          const eqStatus = () =>
            Object.assign(
              Promise.resolve({
                data: h.state.statusRecipientRows,
                error: null,
              }),
              { eq: eqStatus, in: inChain }
            );
          const inChain = () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: [], error: null }),
            }),
          });
          void statusChain;
          return {
            select: () => ({ eq: eqStatus }),
            update: (values: Record<string, unknown>) => {
              const filters: Record<string, unknown> = {};
              const chain = {
                eq: (column: string, value: unknown) => {
                  filters[column] = value;
                  return chain;
                },
                in: (column: string, value: unknown) => {
                  filters[column] = value;
                  return chain;
                },
                then: (resolve: (r: unknown) => unknown) => {
                  h.state.recipientUpdates.push({
                    values,
                    id: filters.id,
                    filters,
                  });
                  return resolve({ error: null });
                },
              };
              return chain;
            },
          };
        }
        case 'messages':
          return {
            // Two different chains land here, told apart by the count
            // option: the prior-message count (head request) and the
            // reply-context parent lookup.
            select: (_columns: string, options?: { head?: boolean }) =>
              options?.head
                ? // priorCustomerMsgCount: select('id',{count,head}).eq().eq()
                  {
                    eq: () => ({
                      eq: () =>
                        Promise.resolve({
                          count: h.state.priorCustomerMsgCount,
                          error: null,
                        }),
                    }),
                  }
                : // Dos cadenas sin `head`: lookupInternalIdByMetaId
                  // (…eq().eq().maybeSingle()) y el casado de estados
                  // (…eq().eq() a secas, awaited).
                  {
                    eq: () => ({
                      eq: () =>
                        Object.assign(
                          Promise.resolve({
                            data: h.state.statusMessageRows,
                            error: null,
                          }),
                          {
                            maybeSingle: () =>
                              Promise.resolve({
                                data: h.state.replyContextParent,
                                error: null,
                              }),
                          }
                        ),
                    }),
                  },
            // Espejo del estado de entrega:
            // update({status}).in('id', ids).in('conversation_id', convs)
            update: (values: Record<string, unknown>) => {
              const captured: {
                values: Record<string, unknown>;
                ids: unknown;
                statusFrom?: string[];
              } = { values, ids: null };
              const filters: Record<string, unknown> = {};
              const chain = {
                in: (column: string, ids: unknown) => {
                  if (column === 'id') {
                    captured.ids = ids;
                    h.state.messageStatusUpdates.push(captured);
                  }
                  if (column === 'status')
                    captured.statusFrom = ids as string[];
                  return chain;
                },
                // Edit / revoke (n15.6): update().eq().eq().select('id').
                eq: (column: string, value: unknown) => {
                  filters[column] = value;
                  return chain;
                },
                select: () => {
                  h.state.messageRewrites.push({ values, filters });
                  return Promise.resolve({
                    data: h.state.messageRewriteResult,
                    error: null,
                  });
                },
                then: (resolve: (r: unknown) => unknown) => {
                  // Applies the status filter the way Postgres would.
                  const cur = h.state.messageCurrentStatus;
                  if (
                    captured.ids &&
                    cur !== null &&
                    (!captured.statusFrom || captured.statusFrom.includes(cur))
                  )
                    h.state.messageCurrentStatus = values.status as string;
                  return resolve({ error: null });
                },
              };
              return chain;
            },
            // Idempotent insert: upsert(...).select('id')
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.upsertCalls.push({ row, options });
              return {
                select: () =>
                  Promise.resolve({
                    data: h.state.messageUpsertResult,
                    error: null,
                  }),
              };
            },
          };
        default:
          throw new Error(`unexpected table: ${table}`);
      }
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      h.state.rpcCalls.push({ name, args });
      if (name === 'record_message_charge' && h.state.chargeRpcError) {
        return Promise.resolve({ data: null, error: h.state.chargeRpcError });
      }
      return Promise.resolve({ data: null, error: null });
    },
    // Service-role Storage, used by the inbound-media mirror (#466).
    storage: {
      from(bucket: string) {
        return {
          upload: (
            path: string,
            _body: unknown,
            options: { contentType?: string }
          ) => {
            h.state.storageUploads.push({ bucket, path, options });
            return Promise.resolve({ error: h.state.storageUploadError });
          },
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://cdn.test/${bucket}/${path}` },
          }),
        };
      },
    },
  }),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  // The GET loop stores verify tokens as `enc:<plaintext>` in this mock
  // so each config row decrypts to a distinct value.
  decrypt: (v: string) => {
    if (h.state.decryptThrows && !v.startsWith('enc:'))
      throw new Error('bad decrypt');
    return v.startsWith('enc:') ? v.slice(4) : 'plain-token';
  },
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}));
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn(async () => h.state.contactByPhone),
  findContactByWaUserId: vi.fn(async () => h.state.contactByWaUserId),
  isUniqueViolation: () => false,
}));
vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () => coex.platformSignatureOk.value,
}));
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  isTemplateWebhookField: () => false,
  handleTemplateWebhookChange: vi.fn(),
}));
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
}));
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}));
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}));
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}));

import { GET, POST } from './route';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
// The real error class: `vi.mock` above keeps everything it does not
// name, so this is the very object the enforcement layer throws.
import { AccountLockedError } from '@/lib/billing/enforce';
import { resetPricingWarningsForTests } from '@/lib/whatsapp/message-charges';

const mockGetMediaUrl = vi.mocked(getMediaUrl);
const mockDownloadMedia = vi.mocked(downloadMedia);

const TEXT_MESSAGE = {
  id: 'wamid.TEST1',
  from: '15551230000',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'hello' },
};

function inboundRequest(
  message: Record<string, unknown> = TEXT_MESSAGE,
  phoneNumberId = 'pn-1'
) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
  return {
    text: async () => JSON.stringify(body),
    headers: { get: () => 'sha256=stub' },
  } as unknown as Request;
}

async function runWebhook(
  message?: Record<string, unknown>,
  phoneNumberId?: string
) {
  const res = await POST(inboundRequest(message, phoneNumberId));
  // Drain the after() callback exactly as the runtime would.
  for (const cb of h.state.afterCallbacks) await cb();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.state.messageUpsertResult = [{ id: 'msg-1' }];
  h.state.priorCustomerMsgCount = 0;
  h.state.replyContextParent = null;
  h.state.conversation = {
    id: 'conv-1',
    unread_count: 0,
    account_id: 'acc-1',
    whatsapp_config_id: 'cfg-pn-1',
  };
  h.state.conversationUpdates = [];
  h.state.conversationUpdateFilters = [];
  h.state.entryPointUpdateError = null;
  h.state.entryPointUpdateThrows = null;
  h.state.upsertCalls = [];
  h.state.rpcCalls = [];
  h.state.chargeRpcError = null;
  h.state.afterCallbacks = [];
  h.state.automationStarted = 0;
  h.state.automationCompleted = 0;
  h.state.automationsCompletedAtAiDispatch = null;
  h.state.mirrorInboundMedia = true;
  h.state.metaPaymentStatus = null;
  h.state.storageUploads = [];
  h.state.storageUploadError = null;
  h.state.fromCalls = [];
  h.state.contactByPhone = {
    id: 'contact-1',
    name: 'Ada',
    phone: '15551230000',
  };
  h.state.contactByWaUserId = null;
  h.state.contactInserts = [];
  h.state.contactUpdates = [];
  h.state.statusMessageRows = [];
  h.state.statusRecipientRows = [];
  h.state.recipientUpdates = [];
  h.state.messageStatusUpdates = [];
  h.state.messageCurrentStatus = null;
  h.state.decryptThrows = false;
  h.state.messageRewrites = [];
  h.state.messageRewriteResult = [{ id: 'orig-1' }];
  h.state.configVerifyTokens = ['tenant-verify-token'];
  h.state.configWrites = [];
  h.state.configVerifyQuery = null;
  vi.unstubAllEnvs();
  // `unstubAllEnvs` only undoes previous `stubEnv` calls; it does not
  // clear a variable exported in the developer's shell. The self-hosted
  // tests below assert the per-tenant loop runs, which needs the
  // platform token absent, so pin it to the empty string (the route
  // treats that as unset) instead of trusting the ambient environment.
  vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', '');
  mockGetMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/abc',
    mimeType: 'image/jpeg',
    fileSize: 2048,
  });
  mockDownloadMedia.mockResolvedValue({
    buffer: Buffer.alloc(2048),
    contentType: 'image/jpeg',
  });
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false });
  h.dispatchInboundToAiReply.mockImplementation(async () => {
    h.state.automationsCompletedAtAiDispatch = h.state.automationCompleted;
  });
  h.dispatchWebhookEvent.mockResolvedValue(undefined);
  h.runAutomationsForTrigger.mockImplementation(() => {
    h.state.automationStarted++;
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        h.state.automationCompleted++;
        resolve();
      }, 0);
    });
  });
});

describe('inbound webhook: idempotent insert (#367)', () => {
  it('a genuine first delivery persists once and fans out downstream', async () => {
    await runWebhook();

    // Inserted via upsert with the (conversation_id, message_id) conflict
    // target — not a bare insert.
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].options).toMatchObject({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    });
    // Downstream side effects ran exactly once.
    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1);
    expect(h.dispatchWebhookEvent).toHaveBeenCalledTimes(1);
  });

  it('R8: message.received sale antes de flujos, automatizaciones e IA', async () => {
    await runWebhook();

    const first = (f: { mock: { invocationCallOrder: number[] } }) =>
      f.mock.invocationCallOrder[0];
    const received = h.dispatchWebhookEvent.mock.calls.findIndex(
      (c) => c[2] === 'message.received'
    );
    const at = h.dispatchWebhookEvent.mock.invocationCallOrder[received];
    expect(received).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(first(h.dispatchInboundToFlows));
    expect(at).toBeLessThan(first(h.runAutomationsForTrigger));
    expect(at).toBeLessThan(first(h.dispatchInboundToAiReply));
  });

  it('a replayed delivery is a no-op: no unread bump, no fan-out', async () => {
    // Upsert hits the unique index and returns no row.
    h.state.messageUpsertResult = [];

    await runWebhook();

    expect(h.state.upsertCalls).toHaveLength(1);
    // None of the downstream side effects fire on a replay.
    expect(h.state.rpcCalls).toHaveLength(0);
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled();
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled();
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled();
  });
});

describe('inbound webhook: atomic unread bump (#369)', () => {
  it('increments unread through the DB-side RPC, not a read-modify-write', async () => {
    await runWebhook();

    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
      args: { p_conversation_id: 'conv-1' },
    });
  });
});

describe('inbound webhook: template quick-reply buttons (#478)', () => {
  // A customer tapping a QUICK_REPLY button on a broadcast template.
  // `context.id` points at the template message we sent — which the
  // broadcast path never wrote to `messages`, so the parent lookup
  // legitimately misses and the reply is stored unquoted.
  const templateButtonTap = {
    id: 'wamid.BTN1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'button',
    button: { text: 'Yes, interested', payload: 'YES_INTERESTED' },
    context: { id: 'wamid.BROADCAST1' },
  };

  it('stores the tap as an interactive reply, not an unsupported message', async () => {
    await runWebhook(templateButtonTap);

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Yes, interested',
      interactive_reply_id: 'YES_INTERESTED',
      reply_to_message_id: null,
    });
  });

  it('routes the tap to flows and fires the interactive_reply trigger', async () => {
    await runWebhook(templateButtonTap);

    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: {
          kind: 'interactive_reply',
          reply_id: 'YES_INTERESTED',
          reply_title: 'Yes, interested',
          meta_message_id: 'wamid.BTN1',
        },
      })
    );
    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType
    );
    expect(triggers).toContain('interactive_reply');
    // The AI auto-reply must stay out of it — a button tap is not a
    // free-text question.
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
  });

  it('falls back to the label when the template button carries no payload', async () => {
    await runWebhook({
      ...templateButtonTap,
      button: { text: 'Track my order' },
    });

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Track my order',
      interactive_reply_id: 'Track my order',
    });
  });
});

describe('inbound webhook: edit, revoke, unsupported, contacts (n15.6)', () => {
  const base = {
    id: 'wamid.NEW',
    from: '15551230000',
    timestamp: '1700000000',
  };
  const expectNoFanOut = () => {
    expect(h.state.upsertCalls).toHaveLength(0);
    expect(h.state.rpcCalls).toHaveLength(0);
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled();
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled();
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
  };

  it('an edit rewrites the original row and inserts nothing', async () => {
    await runWebhook({
      ...base,
      type: 'edit',
      edit: {
        original_message_id: 'wamid.ORIG',
        message: { type: 'text', text: { body: 'corregido' } },
      },
    });
    expect(h.state.messageRewrites).toEqual([
      {
        values: { content_text: 'corregido' },
        filters: { conversation_id: 'conv-1', message_id: 'wamid.ORIG' },
      },
    ]);
    expectNoFanOut();
  });

  it('a revoke marks the original as deleted and inserts nothing', async () => {
    await runWebhook({
      ...base,
      type: 'revoke',
      revoke: { original_message_id: 'wamid.ORIG' },
    });
    expect(h.state.messageRewrites[0]).toMatchObject({
      values: { content_text: '[deleted]', content_type: 'text' },
      filters: { conversation_id: 'conv-1', message_id: 'wamid.ORIG' },
    });
    expectNoFanOut();
  });

  it('a revoke whose original is unknown logs ids only and inserts nothing', async () => {
    h.state.messageRewriteResult = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runWebhook({
      ...base,
      type: 'revoke',
      revoke: { original_message_id: 'wamid.GONE' },
    });
    expect(warn).toHaveBeenCalledWith(
      '[webhook] edit/revoke target not found:',
      JSON.stringify({
        wamid: 'wamid.NEW',
        originalId: 'wamid.GONE',
        type: 'revoke',
      })
    );
    warn.mockRestore();
    expectNoFanOut();
  });

  it('an unsupported message keeps its real subtype, and 131060 reads as unavailable', async () => {
    await runWebhook({
      ...base,
      type: 'unsupported',
      unsupported: { type: 'poll_creation' },
    });
    expect(h.state.upsertCalls[0].row.content_text).toBe(
      '[Unsupported message type: poll_creation]'
    );

    h.state.upsertCalls = [];
    h.state.afterCallbacks = [];
    await runWebhook({
      ...base,
      type: 'unsupported',
      errors: [{ code: 131060 }],
    });
    expect(h.state.upsertCalls[0].row.content_text).toBe(
      '[Unsupported message type: unavailable]'
    );
  });

  it('a shared contact is stored with its name and phone', async () => {
    await runWebhook({
      ...base,
      type: 'contacts',
      contacts: [
        {
          name: { formatted_name: 'Ana Pérez' },
          phones: [{ phone: '+1 809 555 0101', wa_id: '18095550101' }],
        },
      ],
    });
    expect(h.state.upsertCalls[0].row.content_text).toBe(
      'Ana Pérez +1 809 555 0101'
    );
  });

  it('a system message stores its body', async () => {
    await runWebhook({
      ...base,
      type: 'system',
      system: { body: 'El cliente cambió su número' },
    });
    expect(h.state.upsertCalls[0].row.content_text).toBe(
      'El cliente cambió su número'
    );
  });
});

describe('inbound webhook: inbound media is mirrored (#466)', () => {
  const IMAGE_MESSAGE = {
    id: 'wamid.IMG1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'image',
    image: { id: '1234567890123456', mime_type: 'image/jpeg', caption: 'hi' },
  };

  it('stores a durable bucket URL instead of the expiring proxy path', async () => {
    await runWebhook(IMAGE_MESSAGE);

    expect(h.state.storageUploads).toHaveLength(1);
    expect(h.state.storageUploads[0].bucket).toBe('chat-media');
    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-image-1700000000.jpg'
    );
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url:
        'https://cdn.test/chat-media/account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
      // Meta's MIME type used to be discarded outright (`void mediaType`).
      media_type: 'image/jpeg',
    });
  });

  it('falls back to the proxy URL when the upload is refused', async () => {
    h.state.storageUploadError = { message: 'mime type not supported' };

    await runWebhook(IMAGE_MESSAGE);

    // The message still lands, and it still lands with a usable URL —
    // the mirror failing must never cost us the message.
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      media_type: 'image/jpeg',
    });
  });

  it('falls back to the proxy URL when the download from Meta throws', async () => {
    mockDownloadMedia.mockRejectedValueOnce(
      new Error('Media download failed: 404')
    );

    await runWebhook(IMAGE_MESSAGE);

    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
    });
  });

  it('skips media larger than the bucket accepts, without downloading it', async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/big',
      mimeType: 'application/pdf',
      fileSize: 40 * 1024 * 1024,
    });

    await runWebhook({
      id: 'wamid.DOC1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '999',
        mime_type: 'application/pdf',
        filename: 'huge.pdf',
      },
    });

    expect(mockDownloadMedia).not.toHaveBeenCalled();
    expect(h.state.storageUploads).toHaveLength(0);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/999',
      media_type: 'application/pdf',
    });
  });

  it("names the object after a document's own filename", async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/doc',
      mimeType: 'application/pdf',
      fileSize: 4096,
    });
    mockDownloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(4096),
      contentType: 'application/pdf',
    });

    await runWebhook({
      id: 'wamid.DOC2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '1234567890123456',
        mime_type: 'application/pdf',
        filename: 'invoice.pdf',
        caption: 'have a look',
      },
    });

    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-invoice.pdf'
    );
  });

  it('does not mirror when the account has opted out', async () => {
    h.state.mirrorInboundMedia = false;

    await runWebhook(IMAGE_MESSAGE);

    expect(mockDownloadMedia).not.toHaveBeenCalled();
    expect(h.state.storageUploads).toHaveLength(0);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      // Still recorded — the MIME type costs nothing and makes the
      // download name right even for proxied media.
      media_type: 'image/jpeg',
    });
  });

  it('mirrors when the column is absent, e.g. a row read before migration 039', async () => {
    h.state.mirrorInboundMedia = undefined;

    await runWebhook(IMAGE_MESSAGE);

    expect(h.state.storageUploads).toHaveLength(1);
  });

  it('leaves text messages alone', async () => {
    await runWebhook();

    expect(mockGetMediaUrl).not.toHaveBeenCalled();
    expect(h.state.storageUploads).toHaveLength(0);
    expect(h.state.upsertCalls[0].row).toMatchObject({ media_type: null });
  });
});

describe('inbound webhook: after() awaits automations (#368)', () => {
  it('every triggered automation settles before the after() callback resolves', async () => {
    await runWebhook();

    // first_inbound_message + new_message_received + keyword_match.
    expect(h.state.automationStarted).toBe(3);
    // If the dispatches were fire-and-forget, completed would still be 0
    // here — the callback would have resolved before the timers fired.
    expect(h.state.automationCompleted).toBe(3);
  });
});

describe('inbound webhook: automations run before the AI (fase 1, §4)', () => {
  it('dispatches AND awaits every automation before dispatchInboundToAiReply', async () => {
    await runWebhook();

    // The reservation makes a double reply impossible either way, but the
    // order decides who usually answers: if the AI asked first, a keyword
    // automation that was still running would lose its own message. Swap
    // the two calls in processMessage, or drop the `await` on the
    // automation loop, and this drops to 0.
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1);
    expect(h.state.automationsCompletedAtAiDispatch).toBe(3);
  });

  it('hands the AI the inbound id the automations were given, so both reserve the same row', async () => {
    await runWebhook();

    const automationContexts = h.runAutomationsForTrigger.mock.calls.map(
      ([input]) => (input as { context: Record<string, unknown> }).context
    );
    expect(automationContexts).toHaveLength(3);
    for (const context of automationContexts) {
      expect(context.inbound_message_id).toBe('msg-1');
    }
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'msg-1' })
    );
  });
});

describe('webhook GET verification: platform token short path', () => {
  function verifyRequest(token: string) {
    const url = new URL('https://crm.example/api/whatsapp/webhook');
    url.searchParams.set('hub.mode', 'subscribe');
    url.searchParams.set('hub.challenge', 'challenge-123');
    url.searchParams.set('hub.verify_token', token);
    return { url: url.toString() } as unknown as Request;
  }

  it('with META_WEBHOOK_VERIFY_TOKEN set, a matching token echoes the challenge without touching whatsapp_config', async () => {
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', 'platform-secret');

    const res = (await GET(verifyRequest('platform-secret'))) as Response;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('challenge-123');
    expect(h.state.fromCalls).not.toContain('whatsapp_config');
  });

  it('with META_WEBHOOK_VERIFY_TOKEN set, a tenant token that only exists in whatsapp_config is refused', async () => {
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', 'platform-secret');

    // Would match a config row — but in platform mode the table is not
    // consulted, so the per-tenant token is no longer a valid credential.
    const res = (await GET(verifyRequest('tenant-verify-token'))) as {
      init?: { status?: number };
    };
    expect(res.init?.status).toBe(403);
    expect(h.state.fromCalls).not.toContain('whatsapp_config');
  });

  it('without META_WEBHOOK_VERIFY_TOKEN, the per-tenant loop is intact: a config token matches', async () => {
    h.state.configVerifyTokens = ['other-tenant', 'tenant-verify-token'];

    const res = (await GET(verifyRequest('tenant-verify-token'))) as Response;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('challenge-123');
    expect(h.state.fromCalls).toContain('whatsapp_config');
  });

  it('without META_WEBHOOK_VERIFY_TOKEN, an unknown token is a 403 after consulting the table', async () => {
    const res = (await GET(verifyRequest('nobody-has-this'))) as {
      init?: { status?: number };
    };
    expect(res.init?.status).toBe(403);
    expect(h.state.fromCalls).toContain('whatsapp_config');
  });

  it('an empty META_WEBHOOK_VERIFY_TOKEN counts as unset', async () => {
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', '');

    const res = (await GET(verifyRequest('tenant-verify-token'))) as Response;
    expect(res.status).toBe(200);
    expect(h.state.fromCalls).toContain('whatsapp_config');
  });

  it('surrounding whitespace in META_WEBHOOK_VERIFY_TOKEN is trimmed, not part of the token', async () => {
    // A secret file or a hand-edited .env line leaves a trailing
    // newline. Untrimmed, the short path activates and never matches:
    // every subscribe 403s.
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', ' platform-secret\n');

    const res = (await GET(verifyRequest('platform-secret'))) as Response;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('challenge-123');
    expect(h.state.fromCalls).not.toContain('whatsapp_config');
  });

  it('a whitespace-only META_WEBHOOK_VERIFY_TOKEN counts as unset', async () => {
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', '   ');

    const res = (await GET(verifyRequest('tenant-verify-token'))) as Response;
    expect(res.status).toBe(200);
    expect(h.state.fromCalls).toContain('whatsapp_config');
  });

  // ------------------------------------------------------------
  // Fase 4 §1 (§5 of the design note): the self-hosted loop stays, the
  // write inside it does not.
  //
  // The old version re-encrypted a legacy CBC verify token to GCM on
  // the way past — a database UPDATE triggered by an unauthenticated
  // GET, reachable by anyone who guesses a verify token. The versioned
  // decrypt of f2.3 reads the legacy format unaided, so the write bought
  // nothing and cost an unauthenticated write path.
  // ------------------------------------------------------------
  it('the per-tenant loop verifies without writing anything back', async () => {
    h.state.configVerifyTokens = ['tenant-verify-token'];

    const res = (await GET(verifyRequest('tenant-verify-token'))) as Response;

    expect(res.status).toBe(200);
    expect(h.state.fromCalls).toContain('whatsapp_config');
    // The point of the test: zero writes on an unauthenticated GET.
    expect(h.state.configWrites).toEqual([]);
  });

  it('a mismatching token writes nothing either', async () => {
    await GET(verifyRequest('nobody-has-this'));
    expect(h.state.configWrites).toEqual([]);
  });

  it('the scan skips rows without a verify token and is bounded', async () => {
    // Platform signup writes `verify_token = NULL`, so in a mixed
    // deployment those rows are dead weight in this query; the limit is
    // the ceiling that keeps a subscribe from scanning the whole table.
    await GET(verifyRequest('tenant-verify-token'));
    expect(h.state.configVerifyQuery).toEqual({ notNull: true, limit: 200 });
  });

  it('the 403 of the platform path warns without echoing either token', async () => {
    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', 'platform-secret');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = (await GET(verifyRequest('attacker-guess'))) as {
      init?: { status?: number };
    };
    expect(res.init?.status).toBe(403);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls[0].map(String).join(' ');
    expect(logged).not.toContain('attacker-guess');
    expect(logged).not.toContain('platform-secret');

    warn.mockRestore();
  });
});
// ---------------------------------------------------------------------------
// CP11 / fase 3 §4 — "lo entrante nunca se bloquea".
//
// Every billing gate in the enforcement layer is wired to REFUSE here, as
// a suspended account with every allowance spent would. The inbound
// message must still land: losing a customer's message over an unpaid
// invoice is damage that cannot be repaired, and it would break the
// tenant's relationship with Meta, who is the one actually charging them
// for the conversation.
//
// This is a structural guard as much as a behavioural one: the webhook
// must not consult the billing layer at all on the storing path, so the
// day someone adds an `assertWritable` to it, this test goes red.
// ---------------------------------------------------------------------------
describe('inbound webhook: billing never blocks what comes in (CP11)', () => {
  beforeEach(() => {
    billingGates.assertWritable.mockRejectedValue(
      new Error('billing said no — and it must not be asked')
    );
    billingGates.assertQuota.mockRejectedValue(
      new Error('billing said no — and it must not be asked')
    );
    billingGates.getEntitlements.mockRejectedValue(
      new Error('billing said no — and it must not be asked')
    );
  });

  it('stores the inbound message with the subscription suspended and every quota spent', async () => {
    await runWebhook();

    // The message is on record…
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
    });
    // …and the conversation was bumped so a human sees it in the inbox.
    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
    });
  });

  it('stores it while a PLATFORM OPERATOR holds the account suspended (fase 4 §2)', async () => {
    // The manual hold of migration 058 is a read-only lock like any
    // other, and CP11 does not bend for it either: cutting a customer
    // off from sending must never lose the messages their own customers
    // send them. The gate is wired to refuse with the exact error a hold
    // produces.
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('active', true)
    );

    await runWebhook();

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
    });
    expect(billingGates.assertWritable).not.toHaveBeenCalled();
  });

  it('stores it for an account that never paid — incomplete, no trial (s9.6)', async () => {
    // Migration 073 seeds every account `incomplete` and read-only until
    // PayPal activates it. A company that connected its number and has not
    // finished paying still gets its customers' messages on record.
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('incomplete')
    );
    billingGates.getEntitlements.mockResolvedValue({
      planId: 'inicio',
      status: 'incomplete',
      limits: {},
      features: [],
      readOnly: true,
      readOnlyReason: 'subscription',
      manualHold: false,
      trialEndsAt: null,
    } as never);

    await runWebhook();

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
    });
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
    });
    expect(billingGates.assertWritable).not.toHaveBeenCalled();
  });

  // p11.1 (R22): a WABA without a payment method in Meta stops
  // DELIVERING what we send; what its customers send still has to land.
  it.each(['missing', 'unknown'])(
    'stores it when the number has meta_payment_status = %s (p11.1)',
    async (status) => {
      h.state.metaPaymentStatus = status;
      await runWebhook();
      expect(h.state.upsertCalls).toHaveLength(1);
      expect(h.state.upsertCalls[0].row).toMatchObject({
        conversation_id: 'conv-1',
        sender_type: 'customer',
      });
      expect(h.state.rpcCalls[0]).toMatchObject({
        name: 'bump_conversation_on_inbound',
      });
    }
  );
  it('stores it for a managed account read-only over an overdue statement (s10.4)', async () => {
    // The cut-off of fase 10: the statement was not paid three days after
    // the period ended, so the account cannot send — and its customers'
    // messages still land. PayPal may have renewed the fee and left the
    // row `active`; the lock comes from the open statement.
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('active')
    );
    billingGates.getEntitlements.mockResolvedValue({
      planId: 'gestionado',
      status: 'active',
      limits: {},
      features: [],
      readOnly: true,
      readOnlyReason: 'statement',
      manualHold: false,
      trialEndsAt: null,
      metaBilling: 'managed',
      paymentMethod: 'paypal',
      openStatement: {
        id: 'st-1',
        periodStart: '2026-10-01T00:00:00.000Z',
        periodEnd: '2026-11-01T00:00:00.000Z',
        totalUsd: 1069.9,
        dueAt: '2026-11-04T00:00:00.000Z',
      },
    } as never);

    await runWebhook();

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
    });
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
    });
    expect(billingGates.assertWritable).not.toHaveBeenCalled();
    expect(billingGates.getEntitlements).not.toHaveBeenCalled();
  });

  it('never asks the billing layer anything while storing an inbound', async () => {
    await runWebhook();

    expect(billingGates.assertWritable).not.toHaveBeenCalled();
    expect(billingGates.assertQuota).not.toHaveBeenCalled();
    expect(billingGates.getEntitlements).not.toHaveBeenCalled();
  });

  // The ENGINES do ask (fase 3 §5: a suspended account's flows and
  // automations stop replying — src/lib/{flows,automations}/meta-send.ts).
  // What must hold is the order: by the time either of them can refuse,
  // the customer's message is already on record.
  it('stores the inbound before either outbound engine is asked anything', async () => {
    const storedWhenAsked: number[] = [];
    h.dispatchInboundToFlows.mockImplementation(async () => {
      storedWhenAsked.push(h.state.upsertCalls.length);
      // What a refused flow returns: the runner logged a failed step
      // and swallowed it.
      return { consumed: false, outcome: 'no_match' };
    });
    h.runAutomationsForTrigger.mockImplementation(async () => {
      storedWhenAsked.push(h.state.upsertCalls.length);
    });

    await runWebhook();

    expect(storedWhenAsked.length).toBeGreaterThan(0);
    // Not "a message exists by the end" — one already existed at each
    // engine's entry.
    expect(storedWhenAsked.every((n) => n === 1)).toBe(true);
  });
});

// ============================================================
// Fase 4 §1 (criterio 4, fila 4d del plan) — «recibe correctamente en
// todos». One account, two numbers: both inbounds are stored, and the
// thread remembers the number the customer wrote to LAST, which is the
// one the reply has to leave through.
//
// The (account_id, contact_id) unique index of migration 036 stays: a
// contact who writes to two of a company's numbers still has ONE
// conversation. What changes is which number that conversation runs on.
// ============================================================

describe('inbound webhook: several numbers per account (fase 4 §1)', () => {
  it('stores messages arriving on either number of the same account', async () => {
    await runWebhook(undefined, 'pn-sales');
    await runWebhook({ ...TEXT_MESSAGE, id: 'wamid.2' }, 'pn-support');

    const stored = h.state.upsertCalls.map((c) => c.row.message_id);
    expect(stored).toContain(TEXT_MESSAGE.id);
    expect(stored).toContain('wamid.2');
    // Both land in the same account's single conversation: the
    // (account_id, contact_id) unique index of 036 is untouched.
    for (const call of h.state.upsertCalls) {
      expect(call.row.conversation_id).toBe('conv-1');
    }
  });

  it('seals the conversation with the number the customer wrote to', async () => {
    // The thread is currently on pn-1; the customer writes to support.
    await runWebhook(undefined, 'pn-support');

    expect(h.state.conversationUpdates).toContainEqual({
      whatsapp_config_id: 'cfg-pn-support',
    });
  });

  it('does not rewrite the seal when the number has not changed', async () => {
    h.state.conversation = {
      id: 'conv-1',
      unread_count: 0,
      account_id: 'acc-1',
      whatsapp_config_id: 'cfg-pn-sales',
    };

    await runWebhook(undefined, 'pn-sales');

    expect(
      h.state.conversationUpdates.filter((u) => 'whatsapp_config_id' in u)
    ).toHaveLength(0);
  });
});

// ============================================================
// BSUID — identidad de WhatsApp sin teléfono (fase 6 §5).
//
// El payload de los casos «sin teléfono» es el que documenta Meta:
// `messages[].from` y `contacts[].wa_id` AUSENTES, `from_user_id` y
// `contacts[].user_id` presentes, y el nombre de usuario en
// `profile.username`.
// ============================================================

/** Un entrante tal y como llega de un usuario con nombre de usuario. */
function bsuidRequest(
  overrides: {
    message?: Record<string, unknown>;
    contact?: Record<string, unknown> | null;
  } = {}
) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'pn-1' },
              contacts:
                overrides.contact === null
                  ? undefined
                  : [
                      overrides.contact ?? {
                        user_id: 'US.1349700000000001',
                        profile: { name: 'Ada', username: 'ada' },
                      },
                    ],
              messages: [
                overrides.message ?? {
                  id: 'wamid.BSUID1',
                  from_user_id: 'US.1349700000000001',
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: 'hola' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  return {
    text: async () => JSON.stringify(body),
    headers: { get: () => 'sha256=stub' },
  } as unknown as Request;
}

async function runBsuidWebhook(overrides?: {
  message?: Record<string, unknown>;
  contact?: Record<string, unknown> | null;
}) {
  const res = await POST(bsuidRequest(overrides));
  for (const cb of h.state.afterCallbacks) await cb();
  return res;
}

describe('inbound webhook: BSUID (fase 6 §5)', () => {
  it('un entrante sin `from` pero con `from_user_id` crea contacto, conversación y mensaje', async () => {
    // Nadie con ese BSUID ni con ese teléfono: es su primer mensaje.
    h.state.contactByPhone = null;
    h.state.contactByWaUserId = null;

    await runBsuidWebhook();

    expect(h.state.contactInserts).toHaveLength(1);
    expect(h.state.contactInserts[0]).toMatchObject({
      account_id: 'acc-1',
      phone: null,
      wa_user_id: 'US.1349700000000001',
      wa_username: 'ada',
      name: 'Ada',
    });
    // Y el mensaje se guarda: lo entrante nunca se bloquea (CP11).
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row.content_text).toBe('hola');
  });

  it('sin nombre de perfil, el contacto se llama «@usuario»', async () => {
    h.state.contactByPhone = null;
    h.state.contactByWaUserId = null;

    await runBsuidWebhook({
      contact: {
        user_id: 'US.1349700000000001',
        profile: { username: 'ada' },
      },
    });

    expect(h.state.contactInserts[0].name).toBe('@ada');
  });

  it('un contacto que ya existe por teléfono recibe su BSUID sin duplicarse', async () => {
    // La agenda ya tiene a Ada por teléfono, todavía sin BSUID.
    h.state.contactByPhone = {
      id: 'contact-1',
      name: 'Ada',
      phone: '15551230000',
    };
    h.state.contactByWaUserId = null;

    // El webhook trae las dos identidades (Meta manda el teléfono
    // porque seguimos dentro de la ventana de 30 días).
    await runBsuidWebhook({
      message: {
        id: 'wamid.BSUID2',
        from: '15551230000',
        from_user_id: 'US.1349700000000001',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'hola' },
      },
      contact: {
        wa_id: '15551230000',
        user_id: 'US.1349700000000001',
        profile: { name: 'Ada', username: 'ada' },
      },
    });

    // Ni un contacto nuevo…
    expect(h.state.contactInserts).toHaveLength(0);
    // …y el BSUID queda escrito en SU fila, acotada por cuenta (CP3).
    expect(h.state.contactUpdates).toHaveLength(1);
    expect(h.state.contactUpdates[0].values).toMatchObject({
      wa_user_id: 'US.1349700000000001',
      wa_username: 'ada',
    });
    expect(h.state.contactUpdates[0].filters).toEqual({
      id: 'contact-1',
      account_id: 'acc-1',
    });
  });

  it('un contacto nacido por BSUID recibe el teléfono cuando Meta lo incluye', async () => {
    h.state.contactByWaUserId = {
      id: 'contact-1',
      name: 'Ada',
      phone: null,
      wa_user_id: 'US.1349700000000001',
      wa_username: 'ada',
    };

    await runBsuidWebhook({
      message: {
        id: 'wamid.BSUID3',
        from: '15551230000',
        from_user_id: 'US.1349700000000001',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'ya te paso mi número' },
      },
      contact: {
        wa_id: '15551230000',
        user_id: 'US.1349700000000001',
        profile: { name: 'Ada', username: 'ada' },
      },
    });

    expect(h.state.contactInserts).toHaveLength(0);
    expect(h.state.contactUpdates).toHaveLength(1);
    expect(h.state.contactUpdates[0].values).toMatchObject({
      phone: '15551230000',
    });
  });

  it('no pisa un teléfono ya guardado con el que trae el webhook', async () => {
    h.state.contactByWaUserId = {
      id: 'contact-1',
      name: 'Ada',
      phone: '15551230000',
      wa_user_id: 'US.1349700000000001',
      wa_username: 'ada',
    };

    await runBsuidWebhook({
      message: {
        id: 'wamid.BSUID4',
        from: '15559999999',
        from_user_id: 'US.1349700000000001',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'hola' },
      },
      contact: {
        wa_id: '15559999999',
        user_id: 'US.1349700000000001',
        profile: { name: 'Ada', username: 'ada' },
      },
    });

    expect(h.state.contactUpdates).toHaveLength(0);
  });

  it('el BSUID llega solo en `contacts[].user_id` y basta', async () => {
    h.state.contactByPhone = null;
    h.state.contactByWaUserId = null;

    await runBsuidWebhook({
      message: {
        id: 'wamid.BSUID5',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'hola' },
      },
    });

    expect(h.state.contactInserts).toHaveLength(1);
    expect(h.state.contactInserts[0].wa_user_id).toBe('US.1349700000000001');
  });

  it('un mensaje sin ninguna identidad se descarta sin tumbar el resto del lote', async () => {
    h.state.contactByPhone = null;
    h.state.contactByWaUserId = null;

    const body = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-1' },
                contacts: [
                  { profile: { name: 'Fantasma' } },
                  {
                    user_id: 'US.1349700000000002',
                    profile: { name: 'Ada', username: 'ada' },
                  },
                ],
                messages: [
                  {
                    id: 'wamid.GHOST',
                    timestamp: '1700000000',
                    type: 'text',
                    text: { body: 'sin identidad' },
                  },
                  {
                    id: 'wamid.GOOD',
                    from_user_id: 'US.1349700000000002',
                    timestamp: '1700000001',
                    type: 'text',
                    text: { body: 'con identidad' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const res = await POST({
      text: async () => JSON.stringify(body),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request);
    for (const cb of h.state.afterCallbacks) await cb();

    expect(
      (res as unknown as { init?: { status?: number } }).init?.status
    ).toBe(200);
    // El ilegible no se guarda; el válido sí. Esto es CP11.
    const stored = h.state.upsertCalls.map((c) => c.row.message_id);
    expect(stored).toEqual(['wamid.GOOD']);
  });
});

describe('estados de entrega: casados por recipient_user_id (fase 6 §5)', () => {
  function statusRequest(status: Record<string, unknown>) {
    const body = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-1' },
                statuses: [status],
              },
            },
          ],
        },
      ],
    };
    return {
      text: async () => JSON.stringify(body),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request;
  }

  async function runStatus(status: Record<string, unknown>) {
    await POST(statusRequest(status));
    for (const cb of h.state.afterCallbacks) await cb();
  }

  it('un estado sin `recipient_id` avanza la fila de difusión igualmente', async () => {
    h.state.statusRecipientRows = [
      { id: 'rcpt-1', status: 'sent', contact_id: 'contact-1' },
    ];

    await runStatus({
      id: 'wamid.OUT1',
      status: 'delivered',
      timestamp: '1700000000',
      recipient_user_id: 'US.1349700000000001',
    });

    expect(h.state.recipientUpdates).toHaveLength(1);
    expect(h.state.recipientUpdates[0].id).toBe('rcpt-1');
    expect(h.state.recipientUpdates[0].values).toMatchObject({
      status: 'delivered',
    });
  });

  it('con varias filas para el mismo wamid, gana la del destinatario del evento', async () => {
    // El BSUID del evento resuelve a `contact-2`.
    h.state.contactByWaUserId = { id: 'contact-2', phone: null };
    h.state.statusRecipientRows = [
      { id: 'rcpt-otro', status: 'sent', contact_id: 'contact-1' },
      { id: 'rcpt-mio', status: 'sent', contact_id: 'contact-2' },
    ];

    await runStatus({
      id: 'wamid.OUT2',
      status: 'read',
      timestamp: '1700000000',
      recipient_user_id: 'US.1349700000000002',
    });

    expect(h.state.recipientUpdates).toHaveLength(1);
    expect(h.state.recipientUpdates[0].id).toBe('rcpt-mio');
  });

  it('el espejo sobre `messages` se acota a las filas de la cuenta', async () => {
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];

    await runStatus({
      id: 'wamid.OUT3',
      status: 'read',
      timestamp: '1700000000',
      recipient_user_id: 'US.1349700000000001',
    });

    expect(h.state.messageStatusUpdates).toHaveLength(1);
    expect(h.state.messageStatusUpdates[0].ids).toEqual(['msg-9']);
    // Y el evento público sale con la cuenta correcta.
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'message.status_updated',
      expect.objectContaining({ whatsapp_message_id: 'wamid.OUT3' })
    );
  });
});

// ============================================================
// s10.1 — lo que Meta cobra por cada mensaje (migración 075).
// La semántica de «nunca pisa con NULL / nunca retrocede» vive en la RPC
// `record_message_charge` y se prueba contra Postgres real
// (progress/checks_meta-pricing-capture.sql). Aquí: qué le manda el
// webhook, y que nada de esto lo tumba.
// ============================================================
describe('una entrega con un elemento malo no pierde el resto (p16.1 A3/A4)', () => {
  function deliveryRequest(changes: unknown[]) {
    return {
      text: async () => JSON.stringify({ entry: [{ id: 'waba-1', changes }] }),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request;
  }
  async function run(changes: unknown[]) {
    await POST(deliveryRequest(changes));
    for (const cb of h.state.afterCallbacks) await cb();
  }
  const msgChange = (messages: unknown[], statuses?: unknown[]) => ({
    field: 'messages',
    value: { metadata: { phone_number_id: 'pn-1' }, messages, statuses },
  });
  const storedIds = () => h.state.upsertCalls.map((c) => c.row.message_id);

  it('un timestamp no numérico no tumba el mensaje siguiente', async () => {
    await run([
      msgChange([
        { ...TEXT_MESSAGE, id: 'wamid.BAD', timestamp: 'garbage' },
        { ...TEXT_MESSAGE, id: 'wamid.GOOD' },
      ]),
    ]);
    expect(storedIds()).toEqual(['wamid.BAD', 'wamid.GOOD']);
  });

  it('un access_token que no descifra no impide guardar el texto', async () => {
    h.state.decryptThrows = true;
    await run([msgChange([TEXT_MESSAGE])]);
    expect(storedIds()).toEqual(['wamid.TEST1']);
  });

  it('un estado que lanza no impide guardar los mensajes del mismo change', async () => {
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];
    h.dispatchWebhookEvent.mockRejectedValueOnce(new Error('subscriber down'));
    await run([
      msgChange(
        [TEXT_MESSAGE],
        [{ id: 'wamid.OUT', status: 'sent', timestamp: '1700000000' }]
      ),
    ]);
    expect(storedIds()).toEqual(['wamid.TEST1']);
  });

  it('un change malformado no impide procesar el siguiente', async () => {
    await run([{ field: 'messages' }, msgChange([TEXT_MESSAGE])]);
    expect(storedIds()).toEqual(['wamid.TEST1']);
  });

  it('`read` seguido de `delivered` deja `read` en messages', async () => {
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];
    h.state.messageCurrentStatus = 'sent';
    const status = (s: string) => [
      msgChange([], [{ id: 'wamid.OUT', status: s, timestamp: '1700000000' }]),
    ];
    await run(status('read'));
    h.state.afterCallbacks = [];
    await run(status('delivered'));
    expect(h.state.messageCurrentStatus).toBe('read');
  });

  it('el UPDATE de broadcast_recipients exige un estado previo válido', async () => {
    h.state.statusRecipientRows = [
      { id: 'rcpt-1', status: 'delivered', contact_id: 'contact-1' },
    ];
    await run([
      msgChange(
        [],
        [{ id: 'wamid.OUT', status: 'read', timestamp: '1700000000' }]
      ),
    ]);
    expect(h.state.recipientUpdates).toHaveLength(1);
    // `read` avanza desde cualquier estado anterior (aunque otro POST lo
    // haya movido entre la lectura y la escritura), nunca desde
    // read/replied/failed.
    expect(h.state.recipientUpdates[0].filters).toEqual({
      id: 'rcpt-1',
      status: ['pending', 'sent', 'delivered'],
    });
  });

  it('failed con errors guarda `Meta <code>: <title>` en error_message', async () => {
    h.state.statusRecipientRows = [
      { id: 'rcpt-1', status: 'sent', contact_id: 'contact-1' },
    ];
    await run([
      msgChange(
        [],
        [
          {
            id: 'wamid.OUT',
            status: 'failed',
            timestamp: '1700000000',
            errors: [{ code: 131049, title: 'Not delivered' }],
          },
        ]
      ),
    ]);
    expect(h.state.recipientUpdates[0].values).toMatchObject({
      status: 'failed',
      error_message: 'Meta 131049: Not delivered',
    });
  });

  it('failed sin errors no escribe error_message', async () => {
    h.state.statusRecipientRows = [
      { id: 'rcpt-1', status: 'sent', contact_id: 'contact-1' },
    ];
    await run([
      msgChange(
        [],
        [{ id: 'wamid.OUT', status: 'failed', timestamp: '1700000000' }]
      ),
    ]);
    expect(h.state.recipientUpdates[0].values).not.toHaveProperty(
      'error_message'
    );
  });

  it('una entry sin `changes` no impide procesar la siguiente', async () => {
    await POST({
      text: async () =>
        JSON.stringify({
          entry: [
            { id: 'waba-0' },
            { id: 'waba-1', changes: [msgChange([TEXT_MESSAGE])] },
          ],
        }),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request);
    for (const cb of h.state.afterCallbacks) await cb();
    expect(storedIds()).toEqual(['wamid.TEST1']);
  });

  it('un change null no hace lanzar al propio catch', async () => {
    await run([null, msgChange([TEXT_MESSAGE])]);
    expect(storedIds()).toEqual(['wamid.TEST1']);
  });

  it('con token indescifrable no se llama a Graph para la media', async () => {
    h.state.decryptThrows = true;
    await run([
      msgChange([
        {
          id: 'wamid.IMG',
          from: '15551230000',
          timestamp: '1700000000',
          type: 'image',
          image: { id: 'media-1', mime_type: 'image/jpeg' },
        },
      ]),
    ]);
    expect(mockGetMediaUrl).not.toHaveBeenCalled();
    expect(storedIds()).toEqual(['wamid.IMG']);
    expect(h.state.upsertCalls[0].row.media_url).toBeNull();
  });
});

describe('cobro de Meta por mensaje (s10.1)', () => {
  // El `pricing` tal como lo manda Meta en `sent` y `delivered`.
  const META_PRICING = {
    billable: true,
    pricing_model: 'PMP',
    category: 'marketing',
    type: 'regular',
  };

  function webhookRequest(value: Record<string, unknown>) {
    const body = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: 'pn-1' }, ...value },
            },
          ],
        },
      ],
    };
    return {
      text: async () => JSON.stringify(body),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request;
  }

  async function runStatuses(...statuses: Record<string, unknown>[]) {
    const res = await POST(webhookRequest({ statuses }));
    for (const cb of h.state.afterCallbacks) await cb();
    return res;
  }

  function chargeCalls() {
    return h.state.rpcCalls.filter((c) => c.name === 'record_message_charge');
  }

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetPricingWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('un estado con pricing de un mensaje de conversación se registra con el mensaje y el número que envió', async () => {
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];

    await runStatuses({
      id: 'wamid.OUT1',
      status: 'sent',
      timestamp: '1700000000',
      recipient_id: '18095550101',
      recipient_user_id: 'US.1349700000000001',
      pricing: META_PRICING,
    });

    expect(chargeCalls()).toHaveLength(1);
    expect(chargeCalls()[0].args).toEqual({
      p_account_id: 'acc-1',
      p_wamid: 'wamid.OUT1',
      p_status: 'sent',
      p_event_at: new Date(1700000000 * 1000).toISOString(),
      // El número del webhook (pn-1 → cfg-pn-1), no el de la conversación.
      p_whatsapp_config_id: 'cfg-pn-1',
      p_message_id: 'msg-9',
      p_broadcast_recipient_id: null,
      p_recipient_phone: '18095550101',
      p_pricing_category: 'marketing',
      p_pricing_billable: true,
      p_pricing_type: 'regular',
      p_pricing_model: 'PMP',
    });
    // El espejo de estado de siempre no cambió.
    expect(h.state.messageStatusUpdates[0].values).toEqual({ status: 'sent' });
  });

  it('un destinatario de difusión (que no pasa por `messages`) se registra con su fila', async () => {
    // El BSUID del evento resuelve al contacto, que tiene teléfono.
    h.state.contactByWaUserId = { id: 'contact-1', phone: '15551230000' };
    h.state.statusRecipientRows = [
      { id: 'rcpt-1', status: 'sent', contact_id: 'contact-1' },
    ];

    await runStatuses({
      id: 'wamid.BC1',
      status: 'delivered',
      timestamp: '1700000060',
      recipient_user_id: 'US.1349700000000001',
      pricing: META_PRICING,
    });

    expect(chargeCalls()).toHaveLength(1);
    expect(chargeCalls()[0].args).toMatchObject({
      p_account_id: 'acc-1',
      p_wamid: 'wamid.BC1',
      p_status: 'delivered',
      p_message_id: null,
      p_broadcast_recipient_id: 'rcpt-1',
      // Sin `recipient_id`, el teléfono sale del contacto resuelto.
      p_recipient_phone: '15551230000',
      p_pricing_category: 'marketing',
    });
    // Y la fila de difusión avanzó como siempre.
    expect(h.state.recipientUpdates[0].values).toMatchObject({
      status: 'delivered',
    });
  });

  it('un estado sin pricing no manda categoría: la RPC solo puede avanzar una fila existente', async () => {
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];

    await runStatuses({
      id: 'wamid.OUT1',
      status: 'read',
      timestamp: '1700000100',
      recipient_user_id: 'US.1349700000000001',
    });

    expect(chargeCalls()).toHaveLength(1);
    expect(chargeCalls()[0].args).toMatchObject({
      p_status: 'read',
      p_pricing_category: null,
      p_pricing_billable: null,
      p_pricing_type: null,
      p_pricing_model: null,
    });
  });

  it('el estado repetido (sent y luego delivered con pricing) llega a la RPC las dos veces, sin NULL de relleno', async () => {
    await runStatuses(
      {
        id: 'wamid.OUT2',
        status: 'sent',
        timestamp: '1700000000',
        recipient_id: '18095550101',
        pricing: META_PRICING,
      },
      {
        id: 'wamid.OUT2',
        status: 'delivered',
        timestamp: '1700000005',
        recipient_id: '18095550101',
        pricing: { ...META_PRICING, billable: 'yes' },
      }
    );

    const calls = chargeCalls();
    expect(calls.map((c) => c.args.p_status)).toEqual(['sent', 'delivered']);
    // Un `billable` que no es booleano viaja como NULL, y la RPC hace
    // COALESCE con lo ya guardado: no pisa el `true` del primer estado.
    expect(calls[1].args.p_pricing_billable).toBeNull();
    expect(calls[1].args.p_pricing_category).toBe('marketing');
  });

  it('un delivered tardío tras read se manda tal cual: el no-retroceso es de la RPC', async () => {
    await runStatuses(
      { id: 'wamid.OUT3', status: 'read', timestamp: '1700000100' },
      {
        id: 'wamid.OUT3',
        status: 'delivered',
        timestamp: '1700000005',
        pricing: META_PRICING,
      }
    );

    const calls = chargeCalls();
    expect(calls.map((c) => c.args.p_status)).toEqual(['read', 'delivered']);
    expect(calls[1].args.p_event_at).toBe(
      new Date(1700000005 * 1000).toISOString()
    );
  });

  it('una categoría desconocida (marketing_lite) se guarda tal cual y avisa una sola vez', async () => {
    const lite = { ...META_PRICING, category: 'marketing_lite' };
    await runStatuses(
      { id: 'wamid.L1', status: 'sent', timestamp: '1', pricing: lite },
      { id: 'wamid.L2', status: 'sent', timestamp: '2', pricing: lite }
    );

    expect(chargeCalls().map((c) => c.args.p_pricing_category)).toEqual([
      'marketing_lite',
      'marketing_lite',
    ]);
    const liteWarnings = warn.mock.calls.filter((c: unknown[]) =>
      String(c[0]).includes('marketing_lite')
    );
    expect(liteWarnings).toHaveLength(1);
  });

  it('si la RPC falla, el webhook responde 200 y el fan-out del estado sale igual', async () => {
    h.state.chargeRpcError = {
      message: 'relation "message_charges" does not exist',
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];

    const res = (await runStatuses({
      id: 'wamid.OUT4',
      status: 'delivered',
      timestamp: '1700000000',
      pricing: META_PRICING,
    })) as unknown as { init?: { status?: number } };

    expect(res.init?.status ?? 200).toBe(200);
    expect(h.state.messageStatusUpdates).toHaveLength(1);
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'message.status_updated',
      expect.objectContaining({ whatsapp_message_id: 'wamid.OUT4' })
    );
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('CP11: con la cuenta incomplete y en solo lectura, el entrante y el estado con pricing se guardan', async () => {
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('incomplete')
    );
    billingGates.assertQuota.mockRejectedValue(
      new Error('billing said no — and it must not be asked')
    );
    billingGates.getEntitlements.mockResolvedValue({
      planId: 'inicio',
      status: 'incomplete',
      limits: {},
      features: [],
      readOnly: true,
      readOnlyReason: 'subscription',
      manualHold: false,
      trialEndsAt: null,
    } as never);
    h.state.statusMessageRows = [
      {
        id: 'msg-9',
        conversation_id: 'conv-1',
        conversations: { account_id: 'acc-1', contact_id: 'contact-1' },
      },
    ];

    await POST(
      webhookRequest({
        contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
        messages: [TEXT_MESSAGE],
        statuses: [
          {
            id: 'wamid.OUT5',
            status: 'delivered',
            timestamp: '1700000000',
            recipient_id: '15551230000',
            pricing: META_PRICING,
          },
        ],
      })
    );
    for (const cb of h.state.afterCallbacks) await cb();

    // El entrante, guardado…
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
    });
    // …el estado, reflejado…
    expect(h.state.messageStatusUpdates[0].values).toEqual({
      status: 'delivered',
    });
    // …y el cobro, registrado: es justo lo que el corte va a facturar.
    expect(chargeCalls()).toHaveLength(1);
    expect(chargeCalls()[0].args).toMatchObject({
      p_wamid: 'wamid.OUT5',
      p_pricing_category: 'marketing',
    });
    expect(billingGates.assertWritable).not.toHaveBeenCalled();
    expect(billingGates.getEntitlements).not.toHaveBeenCalled();
  });
});

// ============================================================
// p11.6 — punto de entrada Click to WhatsApp (migración 082)
// ============================================================
describe('punto de entrada Click to WhatsApp (p11.6)', () => {
  const REFERRAL = {
    source_type: 'ad',
    source_id: '123',
    headline: 'Promo',
    ctwa_clid: 'x',
    body: 'texto largo del anuncio',
  };
  // Un `timestamp` de hace un minuto: la ventana es timestamp + 72 h.
  const tsSeconds = () => Math.floor(Date.now() / 1000) - 60;
  const adMessage = (overrides: Record<string, unknown> = {}) => ({
    ...TEXT_MESSAGE,
    id: 'wamid.CTWA1',
    timestamp: String(tsSeconds()),
    referral: REFERRAL,
    ...overrides,
  });
  const entryPointUpdates = () =>
    h.state.conversationUpdates
      .map((row, i) => ({ row, filters: h.state.conversationUpdateFilters[i] }))
      .filter(({ row }) => 'entry_point_source' in row);
  const bumpCalls = () =>
    h.state.rpcCalls.filter((c) => c.name === 'bump_conversation_on_inbound');
  /** La fila que devuelve findOrCreateConversation, con las columnas 082. */
  const conv = () =>
    h.state.conversation as typeof h.state.conversation & {
      entry_point_at?: string | null;
      free_window_until?: string | null;
    };
  const statusOf = (res: unknown) =>
    (res as { init?: { status?: number } }).init?.status ?? 200;

  it('R11: un referral de anuncio guarda ctwa_ad y la ventana de 72 h, filtrado por id y account_id', async () => {
    const ts = tsSeconds();
    const res = await runWebhook(adMessage({ timestamp: String(ts) }));

    expect(statusOf(res)).toBe(200);
    const updates = entryPointUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].row).toEqual({
      entry_point_source: 'ctwa_ad',
      entry_point_at: new Date(ts * 1000).toISOString(),
      free_window_until: new Date(ts * 1000 + 72 * 3600 * 1000).toISOString(),
      // R7: sin `body`.
      entry_point_referral: {
        source_type: 'ad',
        source_id: '123',
        headline: 'Promo',
        ctwa_clid: 'x',
      },
    });
    expect(updates[0].filters).toEqual([
      ['eq', 'id', 'conv-1'],
      ['eq', 'account_id', 'acc-1'],
      ['is', 'entry_point_at', null],
    ]);
  });

  it('R11: un referral más antiguo que el guardado no pisa la conversación', async () => {
    const ts = tsSeconds();
    conv().entry_point_at = new Date((ts + 30) * 1000).toISOString();
    await runWebhook(adMessage({ timestamp: String(ts) }));
    expect(entryPointUpdates()).toHaveLength(0);
    // El resto del entrante, igual.
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(bumpCalls()).toHaveLength(1);
  });

  it('R11: un referral más nuevo que el guardado escribe con el filtro optimista', async () => {
    const prev = new Date(Date.now() - 5 * 86400 * 1000).toISOString();
    conv().entry_point_at = prev;
    await runWebhook(adMessage());
    const updates = entryPointUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].filters).toContainEqual(['eq', 'entry_point_at', prev]);
  });

  it('R12: una repetición de Meta no toca las columnas de punto de entrada', async () => {
    h.state.messageUpsertResult = [];
    await runWebhook(adMessage());
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(entryPointUpdates()).toHaveLength(0);
  });

  it('R12: el mismo payload dos veces escribe una sola vez', async () => {
    const msg = adMessage();
    await runWebhook(msg);
    h.state.afterCallbacks = [];
    h.state.messageUpsertResult = [];
    await runWebhook(msg);
    expect(h.state.upsertCalls).toHaveLength(2);
    expect(entryPointUpdates()).toHaveLength(1);
  });

  it('R13: un entrante sin referral no escribe y la ventana abierta sigue igual', async () => {
    const until = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
    conv().entry_point_at = new Date(
      Date.now() - 24 * 3600 * 1000
    ).toISOString();
    conv().free_window_until = until;
    await runWebhook();
    expect(entryPointUpdates()).toHaveLength(0);
    expect(conv().free_window_until).toBe(until);
    expect(h.state.upsertCalls).toHaveLength(1);
  });

  it.each([
    ['cadena', 'ad'],
    ['número', 7],
    ['array', [REFERRAL]],
    ['null', null],
  ])(
    'CP11: un referral malformado (%s) no escribe ni rompe el entrante',
    async (_label, referral) => {
      const res = await runWebhook(adMessage({ referral }));
      expect(statusOf(res)).toBe(200);
      expect(entryPointUpdates()).toHaveLength(0);
      expect(h.state.upsertCalls).toHaveLength(1);
      expect(bumpCalls()).toHaveLength(1);
      expect(h.runAutomationsForTrigger).toHaveBeenCalled();
    }
  );

  it('CP11/R10: un timestamp futuro guarda el origen con la hora de recepción y sin ventana', async () => {
    const before = Date.now();
    await runWebhook(
      adMessage({ timestamp: String(Math.floor(before / 1000) + 3600) })
    );
    const updates = entryPointUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].row.entry_point_source).toBe('ctwa_ad');
    expect(updates[0].row.free_window_until).toBeNull();
    const at = Date.parse(updates[0].row.entry_point_at as string);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(bumpCalls()).toHaveLength(1);
  });

  it('CP11: un timestamp no numérico responde 200 y no deja escapar la excepción', async () => {
    // Deuda previa (fuera de p11.6): el `created_at` del INSERT hace
    // `new Date(parseInt('abc') * 1000).toISOString()`, que lanza
    // RangeError antes de llegar aquí. El webhook igual responde 200 y
    // after() no rechaza (processWebhook lo captura).
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(inboundRequest(adMessage({ timestamp: 'abc' })));
    expect(statusOf(res)).toBe(200);
    for (const cb of h.state.afterCallbacks) {
      await expect(Promise.resolve(cb())).resolves.not.toThrow();
    }
    err.mockRestore();
  });

  it('R14: si el update del punto de entrada falla, el mensaje, el bump, el resto del pipeline y el 200 siguen', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.entryPointUpdateError = { message: 'column does not exist' };

    const res = await runWebhook(adMessage());

    expect(statusOf(res)).toBe(200);
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(bumpCalls()).toHaveLength(1);
    expect(h.dispatchInboundToFlows).toHaveBeenCalled();
    expect(h.runAutomationsForTrigger).toHaveBeenCalled();
    expect(h.dispatchInboundToAiReply).toHaveBeenCalled();
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'message.received',
      expect.anything()
    );
    expect(err).toHaveBeenCalledWith(
      '[webhook] entry point update failed:',
      'column does not exist'
    );
    // Sin contenido del mensaje ni del referral en el log.
    const logged = JSON.stringify(
      err.mock.calls.filter((c) =>
        String(c[0]).includes('entry point update failed')
      )
    );
    expect(logged).not.toContain('hello');
    expect(logged).not.toContain('Promo');
    err.mockRestore();
  });

  it('R14: si el update lanza, el pipeline sigue igual', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.entryPointUpdateThrows = new Error('socket hang up');

    const res = await runWebhook(adMessage());

    expect(statusOf(res)).toBe(200);
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(bumpCalls()).toHaveLength(1);
    expect(h.runAutomationsForTrigger).toHaveBeenCalled();
    expect(h.dispatchInboundToAiReply).toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(
      '[webhook] entry point update failed:',
      'socket hang up'
    );
    err.mockRestore();
  });

  it('R15: con la cuenta en solo lectura (manual_hold) guarda el entrante y su punto de entrada', async () => {
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('active', true)
    );
    billingGates.getEntitlements.mockResolvedValue({
      planId: 'inicio',
      status: 'past_due',
      limits: {},
      features: [],
      readOnly: true,
      readOnlyReason: 'manual_hold',
      manualHold: true,
      trialEndsAt: null,
    } as never);

    await runWebhook(adMessage());

    expect(h.state.upsertCalls).toHaveLength(1);
    const updates = entryPointUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].row.entry_point_source).toBe('ctwa_ad');
    expect(billingGates.assertWritable).not.toHaveBeenCalled();
    expect(billingGates.getEntitlements).not.toHaveBeenCalled();
  });

  it('una reacción con referral no pasa por el punto de entrada', async () => {
    await runWebhook({
      id: 'wamid.R1',
      from: '15551230000',
      timestamp: String(tsSeconds()),
      type: 'reaction',
      reaction: { message_id: 'wamid.X', emoji: '👍' },
      referral: REFERRAL,
    });
    expect(entryPointUpdates()).toHaveLength(0);
  });
});

// p11.3 R14 (CP11): a number that spent its free service quota, on an
// account that chose `pause_ai`, still stores every inbound exactly as
// before and still hands it to the AI dispatch — the pause lives INSIDE
// `dispatchInboundToAiReply` (it decides not to reply), never in the
// webhook. The dispatch stand-in runs the real `isAiPausedByServiceCap`
// against an exhausted, paused account and only "sends" if it says no.
describe('inbound webhook: free service quota spent with pause_ai (p11.3)', () => {
  it('persists the inbound, calls the AI dispatch, and nothing is sent', async () => {
    const { isAiPausedByServiceCap } = await vi.importActual<
      typeof import('@/lib/billing/service-cap')
    >('@/lib/billing/service-cap');
    const aiSend = vi.fn();
    const pausedDb = {
      from: (table: string) => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () => Promise.resolve({ data: [], error: null }),
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'accounts'
                  ? { service_cap_action: 'pause_ai' }
                  : table === 'subscriptions'
                    ? { meta_billing: 'direct' }
                    : { id: 'cfg-pn-1' },
              error: null,
            }),
        };
        return chain;
      },
      rpc: () =>
        Promise.resolve({
          data: [{ whatsapp_config_id: 'cfg-pn-1', used: 1000, billable: 1 }],
          error: null,
        }),
    };
    const pausedDecisions: boolean[] = [];
    h.dispatchInboundToAiReply.mockImplementation(
      async (args: { accountId: string; conversationId: string }) => {
        const paused = await isAiPausedByServiceCap(
          pausedDb as unknown as Parameters<typeof isAiPausedByServiceCap>[0],
          {
            accountId: args.accountId,
            conversationId: args.conversationId,
            sealedConfigId: 'cfg-pn-1',
          }
        );
        pausedDecisions.push(paused);
        if (!paused) aiSend();
      }
    );

    await runWebhook();

    // Stored exactly once, as always.
    expect(h.state.upsertCalls).toHaveLength(1);
    // Handed to the AI dispatch, which decided to stay quiet.
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1);
    expect(pausedDecisions).toEqual([true]);
    expect(aiSend).not.toHaveBeenCalled();
  });
});

// ============================================================
// #1651 — coexistencia: ecos, historial, libreta, baja del socio y
// la entrega de prueba del panel de Meta.
// ============================================================

describe('coexistencia (#1651)', () => {
  const BUSINESS = '18295479000';
  const meta = (phoneNumberId = 'pn-1') => ({
    display_phone_number: BUSINESS,
    phone_number_id: phoneNumberId,
  });
  const echoChange = (phoneNumberId = 'pn-1') => ({
    field: 'smb_message_echoes',
    value: {
      messaging_product: 'whatsapp',
      metadata: meta(phoneNumberId),
      message_echoes: [
        {
          from: BUSINESS,
          to: '15551230000',
          id: 'wamid.ECHO',
          timestamp: '1762100000',
          type: 'text',
          text: { body: 'desde el teléfono' },
        },
      ],
    },
  });
  const historyChange = (phoneNumberId = 'pn-1') => ({
    field: 'history',
    value: {
      messaging_product: 'whatsapp',
      metadata: meta(phoneNumberId),
      history: [
        {
          metadata: { phase: 0, chunk_order: 1, progress: 100 },
          threads: [{ id: '15551230000', messages: [] }],
        },
      ],
    },
  });
  const stateSyncChange = () => ({
    field: 'smb_app_state_sync',
    value: {
      messaging_product: 'whatsapp',
      metadata: meta(),
      state_sync: [
        {
          type: 'contact',
          action: 'add',
          contact: { full_name: 'Ada', phone_number: '15551230000' },
        },
      ],
    },
  });
  const messagesChange = () => ({
    field: 'messages',
    value: {
      metadata: { phone_number_id: 'pn-1' },
      contacts: [{ wa_id: '15551230000', profile: { name: 'Ada' } }],
      messages: [TEXT_MESSAGE],
    },
  });
  const partnerRemoved = {
    field: 'account_update',
    value: {
      event: 'PARTNER_REMOVED',
      waba_id: 'waba-1',
      reason: 'PRIMARY_INACTIVITY',
      initiated_by: 'SYSTEM',
    },
  };
  const panelBody = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '0',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: {
                display_phone_number: '16505551111',
                phone_number_id: '123456123',
              },
              messages: [TEXT_MESSAGE],
            },
          },
        ],
      },
    ],
  };

  function request(body: unknown) {
    return {
      text: async () => JSON.stringify(body),
      headers: { get: () => 'sha256=stub' },
    } as unknown as Request;
  }
  async function deliver(body: unknown) {
    const res = (await POST(request(body))) as unknown as {
      body: unknown;
      init?: { status?: number };
    };
    for (const cb of h.state.afterCallbacks) await cb();
    return res;
  }
  const wabaBody = (...changes: unknown[]) => ({
    entry: [{ id: 'waba-1', changes }],
  });

  let logs: string[] = [];
  beforeEach(() => {
    coex.platformSignatureOk.value = true;
    coex.verifyTenantAppSignature.mockResolvedValue(false);
    coex.handleCoexistenceChange.mockResolvedValue({ batchIds: [] });
    logs = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map((a) => String(a)).join(' '));
      });
    }
  });

  function expectNoInboundFanOut() {
    expect(h.state.upsertCalls).toEqual([]);
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled();
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled();
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled();
    expect(h.state.rpcCalls).toEqual([]);
  }

  it.each([
    ['smb_message_echoes', echoChange],
    ['history', historyChange],
    ['smb_app_state_sync', stateSyncChange],
  ])(
    '%s reaches handleCoexistenceChange with the resolved config, never processMessage',
    async (field, make) => {
      const change = make();
      await deliver(wabaBody(change));
      expect(coex.handleCoexistenceChange).toHaveBeenCalledTimes(1);
      const [, gotField, gotValue, gotConfig] = coex.handleCoexistenceChange
        .mock.calls[0] as unknown as [
        unknown,
        string,
        unknown,
        Record<string, unknown>,
      ];
      expect(gotField).toBe(field);
      expect(gotValue).toEqual(change.value);
      expect(gotConfig).toMatchObject({
        id: 'cfg-pn-1',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone_number_id: 'pn-1',
        display_phone_number: BUSINESS,
      });
      expectNoInboundFanOut();
      // Nothing queued → nothing to drain.
      expect(coex.drainCoexistenceBatches).not.toHaveBeenCalled();
    }
  );

  it('drains once, after the messages of the same delivery, with the batch ids and receivedAt + 45 s', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    coex.handleCoexistenceChange.mockResolvedValue({ batchIds: ['b-1'] });
    let upsertsAtDrain = -1;
    coex.drainCoexistenceBatches.mockImplementationOnce(async () => {
      upsertsAtDrain = h.state.upsertCalls.length;
      return { processed: 1, completed: 1, pending: 0, failed: 0 };
    });
    await deliver(wabaBody(historyChange(), messagesChange()));
    expect(coex.drainCoexistenceBatches).toHaveBeenCalledTimes(1);
    expect(
      (coex.drainCoexistenceBatches.mock.calls[0] as unknown as unknown[])[1]
    ).toEqual({
      deadline: 1_045_000,
      batchIds: ['b-1'],
    });
    // The ordinary inbound was stored before the drain started.
    expect(upsertsAtDrain).toBe(1);
  });

  it('a phone_number_id without config neither writes nor queues', async () => {
    await deliver(wabaBody(echoChange('pn-none'), historyChange('pn-none')));
    expect(coex.handleCoexistenceChange).not.toHaveBeenCalled();
    expect(coex.drainCoexistenceBatches).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes('No config found'))).toBe(true);
  });

  it('account_update reaches handleAccountUpdate with entry.id and the signer, no phone_number_id error', async () => {
    const body = wabaBody(partnerRemoved);
    await deliver(body);
    expect(coex.handleAccountUpdate).toHaveBeenCalledTimes(1);
    const [, wabaId, value, auth] = coex.handleAccountUpdate.mock
      .calls[0] as unknown as [
      unknown,
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(wabaId).toBe('waba-1');
    expect(value).toEqual(partnerRemoved.value);
    expect(auth).toEqual({
      signer: 'platform',
      rawBody: JSON.stringify(body),
      signature: 'sha256=stub',
    });
    expect(logs.some((l) => l.includes('change without phone_number_id'))).toBe(
      false
    );
  });

  it('account_update signed by a tenant app carries signer tenant', async () => {
    coex.platformSignatureOk.value = false;
    coex.verifyTenantAppSignature.mockResolvedValue(true);
    await deliver(wabaBody(partnerRemoved));
    expect(
      (coex.handleAccountUpdate.mock.calls[0] as unknown as unknown[])[3]
    ).toMatchObject({ signer: 'tenant' });
  });

  it('panel test with an invalid signature → 200, logged as such, not a rejection, no after()', async () => {
    coex.platformSignatureOk.value = false;
    const res = await deliver(panelBody);
    expect(res.init?.status).toBe(200);
    expect(res.body).toEqual({ status: 'test' });
    const line = logs.find((l) =>
      l.includes('[webhook] meta panel test delivery')
    );
    expect(line).toContain('"verified":false');
    expect(line).toContain('"fields":["messages"]');
    expect(
      logs.some((l) => l.includes('rejected request with invalid signature'))
    ).toBe(false);
    expect(coex.logRejectedDelivery).not.toHaveBeenCalled();
    expect(h.state.afterCallbacks).toEqual([]);
  });

  it('panel test with a valid signature → verified:true and nothing processed', async () => {
    await deliver(panelBody);
    expect(
      logs.find((l) => l.includes('[webhook] meta panel test delivery'))
    ).toContain('"verified":true');
    expect(logs.some((l) => l.includes('No config found'))).toBe(false);
    expect(h.state.fromCalls).toEqual([]);
    expectNoInboundFanOut();
  });

  it('a real delivery with an invalid signature is still a 401 with the diagnostic', async () => {
    coex.platformSignatureOk.value = false;
    const res = await deliver(wabaBody(echoChange()));
    expect(res.init?.status).toBe(401);
    expect(coex.logRejectedDelivery).toHaveBeenCalledTimes(1);
    expect(
      logs.some((l) => l.includes('rejected request with invalid signature'))
    ).toBe(true);
    expect(h.state.afterCallbacks).toEqual([]);
  });

  it('billing never blocks: an echo and a history chunk reach their handler with the account suspended', async () => {
    billingGates.assertWritable.mockRejectedValue(
      new AccountLockedError('active', true)
    );
    billingGates.assertQuota.mockRejectedValue(new Error('quota spent'));
    billingGates.getEntitlements.mockRejectedValue(new Error('no plan'));
    coex.handleCoexistenceChange.mockResolvedValueOnce({ batchIds: [] });
    coex.handleCoexistenceChange.mockResolvedValueOnce({ batchIds: ['b-9'] });
    await deliver(wabaBody(echoChange(), historyChange()));
    expect(
      coex.handleCoexistenceChange.mock.calls.map(
        (c) => (c as unknown as unknown[])[1]
      )
    ).toEqual(['smb_message_echoes', 'history']);
    expect(coex.drainCoexistenceBatches).toHaveBeenCalledTimes(1);
    for (const gate of Object.values(billingGates)) {
      expect(gate).not.toHaveBeenCalled();
    }
  });
});

describe('inbound webhook: voice notes reach the AI (n15.1, R4–R6)', () => {
  const VOICE_MESSAGE = {
    id: 'wamid.VOICE1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'audio',
    audio: { id: '9876543210987654', mime_type: 'audio/ogg; codecs=opus' },
  };

  beforeEach(() => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/voice',
      mimeType: 'audio/ogg',
      fileSize: 2048,
    });
    mockDownloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(2048),
      contentType: 'audio/ogg',
    });
  });

  it('dispatches a voice note to the AI with its Meta media id and token (R4)', async () => {
    await runWebhook(VOICE_MESSAGE);
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1);
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as {
      inboundMessageId: string;
      voiceNote?: { metaMediaId: string; accessToken: string };
    };
    expect(args.inboundMessageId).toBe('msg-1');
    expect(args.voiceNote?.metaMediaId).toBe('9876543210987654');
    expect(typeof args.voiceNote?.accessToken).toBe('string');
    expect(args.voiceNote?.accessToken).not.toBe('');
  });

  it('a text inbound is dispatched without voiceNote (R5)', async () => {
    await runWebhook();
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1);
    expect(h.dispatchInboundToAiReply.mock.calls[0][0]).not.toHaveProperty(
      'voiceNote'
    );
  });

  // n15.2 R1 reverses n15.1's «an image without caption does not wake
  // the AI»: a photo now dispatches, carrying its Meta media id.
  it('an image without caption wakes the AI with inboundImage (n15.2 R1)', async () => {
    await runWebhook({
      id: 'wamid.IMG2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'image',
      image: { id: '1234567890123456', mime_type: 'image/jpeg' },
    });
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1);
    expect(h.dispatchInboundToAiReply.mock.calls[0][0]).toMatchObject({
      inboundImage: { metaMediaId: '1234567890123456' },
    });
    expect(h.dispatchInboundToAiReply.mock.calls[0][0]).not.toHaveProperty(
      'voiceNote'
    );
  });

  it('a sticker still does not wake the AI (n15.2 R3)', async () => {
    await runWebhook({
      id: 'wamid.STK1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'sticker',
      sticker: { id: '6543210987654321', mime_type: 'image/webp' },
    });
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
  });

  it('a voice note a flow consumed is not dispatched (R6)', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true });
    await runWebhook(VOICE_MESSAGE);
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled();
  });
});

describe('inbound webhook: message.interactive_reply (cabbity-health W1)', () => {
  const events = () =>
    h.dispatchWebhookEvent.mock.calls.map((c) => c[2] as string);
  const dataOf = (event: string) =>
    h.dispatchWebhookEvent.mock.calls.find((c) => c[2] === event)?.[3];

  it('a template quick-reply tap emits it with the payload untouched, next to message.received', async () => {
    await runWebhook({
      id: 'wamid.BTN9',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'button',
      button: { text: 'Confirmo', payload: 'chr1:ab12cd34:confirm' },
      context: { id: 'wamid.TPL9' },
    });

    expect(events()).toEqual(['message.received', 'message.interactive_reply']);
    expect(dataOf('message.interactive_reply')).toEqual({
      conversation_id: 'conv-1',
      contact_id: 'contact-1',
      whatsapp_message_id: 'wamid.BTN9',
      context_whatsapp_message_id: 'wamid.TPL9',
      reply_id: 'chr1:ab12cd34:confirm',
      reply_title: 'Confirmo',
      phone: '15551230000',
    });
  });

  it('an interactive button_reply emits it with the button id', async () => {
    await runWebhook({
      id: 'wamid.BTN10',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'interactive',
      interactive: { button_reply: { id: 'opt-1', title: 'Sí' } },
    });

    expect(dataOf('message.interactive_reply')).toMatchObject({
      reply_id: 'opt-1',
      reply_title: 'Sí',
      context_whatsapp_message_id: null,
    });
  });

  it('a plain text message does not emit it', async () => {
    await runWebhook();
    expect(events()).toEqual(['message.received']);
  });
});
