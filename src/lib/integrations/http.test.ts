import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetRateLimitForTests } from '@/lib/rate-limit';

import { performIntegrationDownload, performIntegrationRequest } from './http';
import type { BuiltRequest } from './request';
import {
  INTEGRATION_MAX_ERROR_BYTES,
  INTEGRATION_MAX_RESPONSE_BYTES,
  INTEGRATION_TIMEOUT_MS,
} from './types';

const REQ: BuiltRequest = {
  url: 'https://health.example.com/api/v1/me',
  method: 'GET',
  headers: { Accept: 'application/json', Authorization: 'Bearer secret' },
  body: undefined,
};

const publicHost = async () => true;

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

beforeEach(() => {
  __resetRateLimitForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('performIntegrationRequest', () => {
  it('R22: a private resolution is blocked without calling fetch', async () => {
    const fetch = vi.fn();
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch,
      isDeliverable: async () => false,
    });
    expect(r.outcome).toBe('blocked');
    expect(r.status).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'https://[::ffff:127.0.0.1]/me',
    'https://[::ffff:169.254.169.254]/latest/meta-data',
    'https://[::ffff:7f00:1]/me',
    'https://[64:ff9b::a9fe:a9fe]/me',
    'https://127.0.0.1/me',
    'https://svc.internal/me',
  ])(
    'R22: the literal %s is blocked before fetch, even if the resolver says yes',
    async (url) => {
      const fetch = vi.fn();
      const r = await performIntegrationRequest(
        'acc-a',
        { ...REQ, url },
        { fetch, isDeliverable: async () => true }
      );
      expect(r.outcome).toBe('blocked');
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('R22: the real resolver refuses IPv4-mapped loopback too', async () => {
    const fetch = vi.fn();
    const r = await performIntegrationRequest(
      'acc-a',
      { ...REQ, url: 'https://[::ffff:127.0.0.1]/me' },
      { fetch }
    );
    expect(r.outcome).toBe('blocked');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('R23: a 302 to an internal host is an http_error, never followed', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
    );
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch,
      isDeliverable: publicHost,
    });
    expect(r).toMatchObject({ outcome: 'http_error', status: 302, data: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({
      redirect: 'manual',
      method: 'GET',
    });
  });

  it('R24: aborts after INTEGRATION_TIMEOUT_MS and reports timeout', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        })
    );
    const pending = performIntegrationRequest('acc-a', REQ, {
      fetch: fetch as unknown as typeof globalThis.fetch,
      isDeliverable: publicHost,
    });
    await vi.advanceTimersByTimeAsync(INTEGRATION_TIMEOUT_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).outcome).toBe('timeout');
  });

  it('R25: a large content-length is refused without reading the body', async () => {
    const cancel = vi.fn(async () => {});
    const getReader = vi.fn();
    const res = {
      status: 200,
      headers: new Headers({
        'content-length': String(INTEGRATION_MAX_RESPONSE_BYTES + 1),
        'content-type': 'application/json',
      }),
      body: { cancel, getReader },
    } as unknown as Response;
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => res,
      isDeliverable: publicHost,
    });
    expect(r.outcome).toBe('too_large');
    expect(cancel).toHaveBeenCalled();
    expect(getReader).not.toHaveBeenCalled();
  });

  it('R25: a stream past 256 KiB (300 KiB+) without content-length is cut and cancelled', async () => {
    const cancel = vi.fn();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 300 KiB útiles y luego más: el lector tiene que cortar antes del final.
        if (sent >= 1024 * 1024) return controller.close();
        sent += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel,
    });
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => new Response(stream, { status: 200 }),
      isDeliverable: publicHost,
    });
    expect(r.outcome).toBe('too_large');
    expect(cancel).toHaveBeenCalled();
    // Dejó de leer en cuanto pasó el máximo.
    expect(sent).toBeLessThanOrEqual(
      INTEGRATION_MAX_RESPONSE_BYTES + 2 * 64 * 1024
    );
  });

  it('R26: the 61st call of an account in a minute is rate limited; another account is not', async () => {
    const fetch = vi.fn(async () => json({ ok: true }));
    for (let i = 0; i < 60; i++) {
      const r = await performIntegrationRequest('acc-a', REQ, {
        fetch,
        isDeliverable: publicHost,
      });
      expect(r.outcome).toBe('ok');
    }
    const limited = await performIntegrationRequest('acc-a', REQ, {
      fetch,
      isDeliverable: publicHost,
    });
    expect(limited.outcome).toBe('rate_limited');
    expect(fetch).toHaveBeenCalledTimes(60);
    const other = await performIntegrationRequest('acc-b', REQ, {
      fetch,
      isDeliverable: publicHost,
    });
    expect(other.outcome).toBe('ok');
  });

  it('parses JSON, returns text otherwise, and flags invalid JSON', async () => {
    const ok = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => json({ data: [{ id: 1 }] }),
      isDeliverable: publicHost,
    });
    expect(ok).toMatchObject({
      outcome: 'ok',
      status: 200,
      data: { data: [{ id: 1 }] },
    });

    const text = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () =>
        new Response('pong', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      isDeliverable: publicHost,
    });
    expect(text).toMatchObject({ outcome: 'ok', data: 'pong' });

    const bad = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () =>
        new Response('{oops', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      isDeliverable: publicHost,
    });
    expect(bad).toMatchObject({
      outcome: 'http_error',
      status: 200,
      data: null,
    });
  });

  it('a 500 is an http_error and the body is discarded', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => json({ error: 'patient 123 secret' }, { status: 500 }),
      isDeliverable: publicHost,
    });
    expect(r).toEqual({
      outcome: 'http_error',
      status: 500,
      data: null,
      latencyMs: r.latencyMs,
    });
  });

  it('a network failure is unreachable', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      isDeliverable: publicHost,
    });
    expect(r.outcome).toBe('unreachable');
  });

  it('measures latency with the injected clock', async () => {
    let t = 1000;
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => {
        t += 250;
        return json({});
      },
      isDeliverable: publicHost,
      now: () => t,
    });
    expect(r.latencyMs).toBe(250);
  });
});

// ---- n13.5 (R19): el cuerpo de error JSON pequeño se conserva ----

describe('performIntegrationRequest: remote errors (n13.5)', () => {
  const HEALTH_422 = {
    error: {
      code: 'validation_failed',
      message: 'El rango no puede pasar de 13 días.',
      field: 'to',
      details: { max_days: 13 },
      request_id: 'req_x',
    },
  };

  it('a 422 JSON error keeps code, message, field and request id', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => json(HEALTH_422, { status: 422 }),
      isDeliverable: publicHost,
    });
    expect(r).toEqual({
      outcome: 'http_error',
      status: 422,
      data: null,
      latencyMs: r.latencyMs,
      remoteError: {
        code: 'validation_failed',
        message: 'El rango no puede pasar de 13 días.',
        field: 'to',
        requestId: 'req_x',
      },
    });
  });

  it('a 500 text/html body is discarded, without remoteError', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () =>
        new Response(JSON.stringify(HEALTH_422), {
          status: 500,
          headers: { 'content-type': 'text/html' },
        }),
      isDeliverable: publicHost,
    });
    expect(r).toMatchObject({ outcome: 'http_error', status: 500 });
    expect(r.remoteError).toBeUndefined();
  });

  it('a declared content-length over 8 KiB is cancelled unread', async () => {
    const cancel = vi.fn(async () => {});
    const getReader = vi.fn();
    const res = {
      status: 422,
      headers: new Headers({
        'content-length': '9000',
        'content-type': 'application/json',
      }),
      body: { cancel, getReader },
    } as unknown as Response;
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => res,
      isDeliverable: publicHost,
    });
    expect(r).toMatchObject({ outcome: 'http_error', status: 422 });
    expect(r.remoteError).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
    expect(getReader).not.toHaveBeenCalled();
  });

  it('a stream past 8 KiB without content-length is cut, without remoteError', async () => {
    const cancel = vi.fn();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 64 * 1024) return controller.close();
        sent += 4 * 1024;
        controller.enqueue(new TextEncoder().encode(' '.repeat(4 * 1024)));
      },
      cancel,
    });
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () =>
        new Response(stream, {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      isDeliverable: publicHost,
    });
    expect(r).toMatchObject({ outcome: 'http_error', status: 409 });
    expect(r.remoteError).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
    expect(sent).toBeLessThanOrEqual(INTEGRATION_MAX_ERROR_BYTES + 8 * 1024);
  });

  it('a 302 with a JSON error body is not read', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => json(HEALTH_422, { status: 302 }),
      isDeliverable: publicHost,
    });
    expect(r).toMatchObject({ outcome: 'http_error', status: 302 });
    expect(r.remoteError).toBeUndefined();
  });

  it('a 2xx is unchanged: no remoteError even with an error-shaped body', async () => {
    const r = await performIntegrationRequest('acc-a', REQ, {
      fetch: async () => json(HEALTH_422),
      isDeliverable: publicHost,
    });
    expect(r).toEqual({
      outcome: 'ok',
      status: 200,
      data: HEALTH_422,
      latencyMs: r.latencyMs,
    });
  });
});

describe('performIntegrationDownload (#1712, R14)', () => {
  const DREQ = {
    url: 'https://erp.example.com/api/v1/assistant/invoices/9/pdf',
    headers: { Authorization: 'Bearer secret' },
  };
  const pdf = (body: BodyInit = '%PDF-1.4', init: ResponseInit = {}) =>
    new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
      ...init,
    });

  it('200 + application/pdf → the bytes', async () => {
    const fetch = vi.fn(async () => pdf());
    const r = await performIntegrationDownload('acc-a', DREQ, {
      fetch: fetch as unknown as typeof globalThis.fetch,
      isDeliverable: publicHost,
    });
    expect(r.ok && new TextDecoder().decode(r.bytes)).toBe('%PDF-1.4');
    expect((fetch.mock.calls[0] as unknown[])[1]).toMatchObject({
      redirect: 'manual',
    });
  });

  it('a 302 is not followed', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://x/' } })
    );
    const r = await performIntegrationDownload('acc-a', DREQ, {
      fetch,
      isDeliverable: publicHost,
    });
    expect(r.ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('text/html fails', async () => {
    const fetch = vi.fn(
      async () =>
        new Response('<html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    );
    const r = await performIntegrationDownload('acc-a', DREQ, {
      fetch,
      isDeliverable: publicHost,
    });
    expect(r.ok).toBe(false);
  });

  it('a body over the cap fails (small cap to keep the test fast)', async () => {
    const fetch = vi.fn(async () => pdf(new Uint8Array(100)));
    const r = await performIntegrationDownload(
      'acc-a',
      DREQ,
      { fetch, isDeliverable: publicHost },
      50
    );
    expect(r).toMatchObject({ ok: false, outcome: 'too_large' });
  });

  it('localhost is blocked without fetch', async () => {
    const fetch = vi.fn();
    const r = await performIntegrationDownload(
      'acc-a',
      { ...DREQ, url: 'https://localhost/x.pdf' },
      { fetch, isDeliverable: publicHost }
    );
    expect(r).toMatchObject({ ok: false, outcome: 'blocked' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an exhausted rate limit is rate_limited without fetch', async () => {
    const fetch = vi.fn(async () => pdf());
    const deps = { fetch, isDeliverable: publicHost };
    let last;
    for (let i = 0; i < 61; i++) {
      last = await performIntegrationDownload('acc-a', DREQ, deps);
    }
    expect(last).toMatchObject({ ok: false, outcome: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(60);
  });
});
