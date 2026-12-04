import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the middleware returns — including redirects.
let mockUser: { id: string } | null = null;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];

vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    }
  ) => ({
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getUser(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getUser: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
    },
  }),
}));

// Imported after the mock is registered.
const { middleware } = await import('./middleware');

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
  mockUser = null;
  refreshedCookies = [];
});

afterEach(() => vi.clearAllMocks());

const ROTATED = {
  name: 'sb-test-auth-token',
  value: 'rotated-refresh-token',
  options: { path: '/', httpOnly: true },
};

describe('middleware — refreshed auth cookies survive redirects', () => {
  it('carries the rotated token when redirecting a signed-in user off /login', async () => {
    mockUser = { id: 'user-1' };
    refreshedCookies = [ROTATED];

    const res = await middleware(new NextRequest('https://app.test/login'));

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/dashboard');
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it('carries the rotated token when redirecting an unauth user to /login', async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: 'cleared' }];

    const res = await middleware(new NextRequest('https://app.test/dashboard'));

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
    expect(res.cookies.get(ROTATED.name)?.value).toBe('cleared');
  });

  it('redirects a signed-in user with an invite token to /join/<token>', async () => {
    mockUser = { id: 'user-1' };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest('https://app.test/login?invite=abc123')
    );

    expect(res.headers.get('location')).toContain('/join/abc123');
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it('passes through (no redirect) for a signed-in user on a protected page', async () => {
    mockUser = { id: 'user-1' };
    refreshedCookies = [ROTATED];

    const res = await middleware(new NextRequest('https://app.test/dashboard'));

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get('location')).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });
});

describe('middleware — /platform is a protected page (s9.1)', () => {
  it.each([
    '/platform',
    '/platform/accounts',
    '/platform/plans',
    '/platform/operators',
    '/platform/aaaaaaaa-0000-4000-8000-000000000001',
  ])('redirects %s to /login without a session', async (path) => {
    mockUser = null;
    const res = await middleware(new NextRequest(`https://app.test${path}`));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
  });

  it('lets a signed-in user through (the page decides, with a 404)', async () => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      new NextRequest('https://app.test/platform/accounts')
    );
    expect(res.headers.get('location')).toBeNull();
  });

  it('does not turn /api/platform/* into a redirect', async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest('https://app.test/api/platform/me')
    );
    expect(res.headers.get('location')).toBeNull();
  });
});

// ============================================================
// A support session writes (s9.5), and every write is recorded.
//
// The middleware cannot verify the cookie on Edge, so it does two things
// by path alone: it refuses the short list a support session never
// reaches (billing, ownership, members, invitations, API keys, a nested
// session, and anything outside /api), and it TAGS every other mutation
// with `x-wacrm-support-*` request headers so the server can record it
// once the session is verified. The tags are stripped from every incoming
// request first, so a client can never supply them.
// ============================================================

/** A header the middleware forwards to the route, as Next encodes it. */
function forwarded(res: Response, name: string): string | null {
  return res.headers.get(`x-middleware-request-${name}`);
}

describe('middleware — support sessions write, and are recorded', () => {
  const SUPPORT = 'wacrm_support_session';
  const SUPPORT_ACTIVE = 'wacrm_support_active';

  // A real token is `<base64url payload>.<hmac>`. The middleware cannot
  // verify the signature (no node:crypto on Edge) but it does read the
  // actor out of the payload, so the fixture has to have one.
  function token(actorUserId: string) {
    const payload = Buffer.from(
      JSON.stringify({
        logId: 'log-1',
        actorUserId,
        accountId: 'acct-t',
        expiresAt: Date.now() + 60_000,
      }),
      'utf8'
    ).toString('base64url');
    return `${payload}.not-checked-here`;
  }

  function request(
    url: string,
    {
      method = 'POST',
      support = true,
      actor = 'operator-1',
    }: { method?: string; support?: boolean; actor?: string } = {}
  ) {
    return new NextRequest(url, {
      method,
      headers: support
        ? { cookie: `${SUPPORT}=${token(actor)}; ${SUPPORT_ACTIVE}=1` }
        : undefined,
    });
  }

  beforeEach(() => {
    mockUser = { id: 'operator-1' };
  });

  it('lets a mutating API request through while the support cookie is present', async () => {
    const res = await middleware(request('https://app.test/api/quick-replies'));
    expect(res.status).not.toBe(403);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'tags %s for the server to record, with a fresh request id',
    async (method) => {
      const res = await middleware(
        request('https://app.test/api/contacts/abc/tags', { method })
      );
      expect(res.status).not.toBe(403);
      expect(forwarded(res, 'x-wacrm-support-method')).toBe(method);
      expect(forwarded(res, 'x-wacrm-support-path')).toBe(
        '/api/contacts/abc/tags'
      );
      expect(forwarded(res, 'x-wacrm-support-request')).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
    }
  );

  it.each([
    ['PUT', '/api/account/integrations/9a000000-0000-4000-8000-000000000001'],
    ['PATCH', '/api/account/integrations/9a000000-0000-4000-8000-000000000001'],
    [
      'DELETE',
      '/api/account/integrations/9a000000-0000-4000-8000-000000000001',
    ],
    [
      'POST',
      '/api/account/integrations/9a000000-0000-4000-8000-000000000001/test',
    ],
  ])(
    'n13.6: lets %s %s through, tagged to be recorded',
    async (method, path) => {
      const res = await middleware(
        request(`https://app.test${path}`, { method })
      );
      expect(res.status).not.toBe(403);
      expect(forwarded(res, 'x-wacrm-support-method')).toBe(method);
      expect(forwarded(res, 'x-wacrm-support-path')).toBe(path);
    }
  );

  it('gives every request its own id, so one request is one row', async () => {
    const a = await middleware(request('https://app.test/api/quick-replies'));
    const b = await middleware(request('https://app.test/api/quick-replies'));
    expect(forwarded(a, 'x-wacrm-support-request')).not.toBe(
      forwarded(b, 'x-wacrm-support-request')
    );
  });

  it('never lets the client supply the tags itself', async () => {
    // Without a support cookie: stripped and not re-added.
    const plain = await middleware(
      new NextRequest('https://app.test/api/quick-replies', {
        method: 'POST',
        headers: {
          'x-wacrm-support-method': 'DELETE',
          'x-wacrm-support-path': '/api/forged',
          'x-wacrm-support-request': '00000000-0000-4000-8000-000000000000',
        },
      })
    );
    expect(forwarded(plain, 'x-wacrm-support-method')).toBeNull();
    expect(forwarded(plain, 'x-wacrm-support-path')).toBeNull();
    expect(forwarded(plain, 'x-wacrm-support-request')).toBeNull();

    // With one: replaced by the middleware's own word.
    const tagged = await middleware(
      new NextRequest('https://app.test/api/quick-replies', {
        method: 'POST',
        headers: {
          cookie: `${SUPPORT}=${token('operator-1')}; ${SUPPORT_ACTIVE}=1`,
          'x-wacrm-support-path': '/api/forged',
          'x-wacrm-support-request': '00000000-0000-4000-8000-000000000000',
        },
      })
    );
    expect(forwarded(tagged, 'x-wacrm-support-path')).toBe(
      '/api/quick-replies'
    );
    expect(forwarded(tagged, 'x-wacrm-support-request')).not.toBe(
      '00000000-0000-4000-8000-000000000000'
    );
  });

  it('does not tag a read', async () => {
    const res = await middleware(
      request('https://app.test/api/quick-replies', { method: 'GET' })
    );
    expect(forwarded(res, 'x-wacrm-support-method')).toBeNull();
  });

  it.each([
    ['POST', '/api/billing/checkout'],
    ['POST', '/api/billing/subscription'],
    ['PATCH', '/api/account'],
    ['POST', '/api/account/transfer-ownership'],
    ['PATCH', '/api/account/members/u-1'],
    ['DELETE', '/api/account/members/u-1'],
    ['POST', '/api/account/invitations'],
    ['DELETE', '/api/account/invitations/i-1'],
    ['POST', '/api/account/webhooks'],
    ['DELETE', '/api/account/webhooks/w-1'],
    ['POST', '/api/invitations/tok/redeem'],
    ['POST', '/api/platform/impersonate'],
  ])('still refuses %s %s during a support session', async (method, path) => {
    const res = await middleware(
      request(`https://app.test${path}`, { method })
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: 'support_session_forbidden',
    });
  });

  it('lets the same routes be READ — the billing and team screens are what tickets are about', async () => {
    for (const path of [
      '/api/billing/status',
      '/api/billing/subscription',
      '/api/account/members',
      '/api/account',
    ]) {
      const res = await middleware(
        request(`https://app.test${path}`, { method: 'GET' })
      );
      expect(res.status, path).not.toBe(403);
    }
  });

  it('does not mistake a sibling path for a blocked one', async () => {
    // `/api/account` is blocked exactly, not as a prefix of every path
    // that happens to start with those letters.
    const res = await middleware(request('https://app.test/api/accounting'));
    expect(res.status).not.toBe(403);
    expect(forwarded(res, 'x-wacrm-support-path')).toBe('/api/accounting');
  });

  it('runs on every /api path, image-looking ones included', async () => {
    // The page matcher skips `*.png` & co. for static assets; an API route
    // ending like that would reach the server untagged and leave no
    // `http` row (review of s9.5). `/api/:path*` is matched on its own.
    const { config } = await import('./middleware');
    expect(config.matcher).toContain('/api/:path*');
  });

  it('refuses a mutating page request, which nothing would record', async () => {
    // Server actions POST to the page route.
    const res = await middleware(request('https://app.test/contacts'));
    expect(res.status).toBe(403);
  });

  it('leaves reads alone — looking is the entire point of a support session', async () => {
    const res = await middleware(
      request('https://app.test/api/quick-replies', { method: 'GET' })
    );
    expect(res.status).not.toBe(403);
  });

  it('leaves ordinary users alone when no support cookie is present', async () => {
    const res = await middleware(
      request('https://app.test/api/quick-replies', { support: false })
    );
    expect(res.status).not.toBe(403);
  });

  it('NEVER blocks the WhatsApp webhook', async () => {
    // Nothing about billing, suspension or support may stop an inbound
    // message from being stored. Meta sends no browser cookie, so this is
    // unreachable in practice — asserted anyway so a refactor cannot make
    // it reachable by accident.
    const res = await middleware(
      request('https://app.test/api/whatsapp/webhook')
    );
    expect(res.status).not.toBe(403);
  });

  it('does not block the public API or the cron sweeps', async () => {
    for (const path of [
      '/api/v1/messages',
      '/api/automations/cron',
      '/api/flows/cron',
      '/api/whatsapp/coexistence/cron',
    ]) {
      const res = await middleware(request(`https://app.test${path}`));
      expect(res.status, path).not.toBe(403);
      expect(res.status, path).not.toBe(401);
    }
  });

  it('lets the coexistence cron through without a session: the handler, not the middleware, answers 401 without x-cron-secret (#1651)', async () => {
    mockUser = null;
    const url = 'https://app.test/api/whatsapp/coexistence/cron';
    const res = await middleware(new NextRequest(url));
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
    expect(res.headers.get('location')).toBeNull();

    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret');
    try {
      const { GET } = await import('./app/api/whatsapp/coexistence/cron/route');
      const handled = await GET(new Request(url));
      expect(handled.status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('still answers 401 to other /api/whatsapp/ routes without a session', async () => {
    mockUser = null;
    for (const path of [
      '/api/whatsapp/coexistence/cron/extra',
      '/api/whatsapp/coexistence',
      '/api/whatsapp/send',
    ]) {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status, path).toBe(401);
    }
  });

  it("does not block the operator's own way out", async () => {
    // Blocking /api/platform would trap an operator inside the session
    // they are trying to leave.
    const res = await middleware(
      request('https://app.test/api/platform/impersonate/stop')
    );
    expect(res.status).not.toBe(403);
    // Nor record it: the platform prefix has its own bitácora.
    expect(forwarded(res, 'x-wacrm-support-method')).toBeNull();
  });

  it('still carries the rotated auth cookies on the 403', async () => {
    refreshedCookies = [ROTATED];
    const res = await middleware(
      request('https://app.test/api/billing/checkout')
    );
    expect(res.status).toBe(403);
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it('carries them on a recorded write too', async () => {
    refreshedCookies = [ROTATED];
    const res = await middleware(request('https://app.test/api/quick-replies'));
    expect(forwarded(res, 'x-wacrm-support-method')).toBe('POST');
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  // ----------------------------------------------------------------
  // A cookie that is not yours must not lock you out.
  //
  // Shared machine: the operator signs out without leaving the session.
  // The next person signs in, the cookie is still there, and for THEM
  // `resolveSupportSession` refuses it — so no banner renders, no exit
  // button exists, and `/api/platform/impersonate/stop` 403s them because
  // they are not an operator. Blocking on it would mean half an hour of
  // "could not save" with nothing on screen explaining why.
  // ----------------------------------------------------------------

  it('does not strand a different user who inherited the cookie', async () => {
    mockUser = { id: 'someone-else' };
    const res = await middleware(
      request('https://app.test/api/billing/checkout', { actor: 'operator-1' })
    );
    expect(res.status).not.toBe(403);
  });

  it('drops the orphan cookies on that same response, both of them', async () => {
    mockUser = { id: 'someone-else' };
    const res = await middleware(
      request('https://app.test/api/quick-replies', { actor: 'operator-1' })
    );
    // `delete` on a response cookie is an immediate expiry.
    expect(res.cookies.get(SUPPORT)?.value).toBe('');
    expect(res.cookies.get(SUPPORT_ACTIVE)?.value).toBe('');
  });

  it('drops them for a signed-out browser too', async () => {
    mockUser = null;
    const res = await middleware(
      request('https://app.test/api/quick-replies', { actor: 'operator-1' })
    );
    expect(res.cookies.get(SUPPORT)?.value).toBe('');
  });

  it('keeps blocking the operator the cookie actually names', async () => {
    // The recovery above must not become the way around the block list
    // for the person whose session it is.
    mockUser = { id: 'operator-1' };
    const res = await middleware(
      request('https://app.test/api/billing/checkout', { actor: 'operator-1' })
    );
    expect(res.status).toBe(403);
    expect(res.cookies.get(SUPPORT)?.value).not.toBe('');
  });

  // ----------------------------------------------------------------
  // The customer's name must not end up in a shared cache.
  //
  // `next.config.ts` puts `public, s-maxage=300, stale-while-revalidate`
  // on everything outside /api, and a production build confirms that
  // value wins even on a dynamically rendered page. The dashboard shell
  // now carries the impersonated company's name and id in its HTML.
  // ----------------------------------------------------------------

  it("forbids shared caching of any page carrying the customer's name", async () => {
    mockUser = { id: 'operator-1' };
    const res = await middleware(
      request('https://app.test/dashboard', { method: 'GET' })
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('leaves the cache header alone when nobody is impersonating', async () => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      request('https://app.test/dashboard', { method: 'GET', support: false })
    );
    expect(res.headers.get('cache-control')).toBeNull();
  });

  it('drops a cookie whose payload is not even readable', async () => {
    mockUser = { id: 'operator-1' };
    const res = await middleware(
      new NextRequest('https://app.test/api/quick-replies', {
        method: 'POST',
        headers: { cookie: `${SUPPORT}=garbage` },
      })
    );
    // Unreadable ⇒ names nobody ⇒ nobody's session ⇒ blocks nobody.
    expect(res.status).not.toBe(403);
    expect(res.cookies.get(SUPPORT)?.value).toBe('');
  });
});

// ----------------------------------------------------------------
// /developers es pública (fase 7 §7, S-A5).
//
// La documentación para clientes vive en el mismo despliegue que el
// panel, así que lo único que la mantiene abierta es que su prefijo NO
// esté en `protectedPaths`. Eso no se ve leyendo la lista: se ve cuando
// alguien añade "/de..." y de paso captura /developers. Estos casos lo
// fijan.
//
// (Este archivo no está formateado con prettier — nunca lo estuvo — así
// que el bloque sigue su estilo en vez de reformatear 300 líneas ajenas.)
// ----------------------------------------------------------------

describe('middleware — /developers se sirve sin sesión', () => {
  const PUBLIC_DOC_PATHS = [
    '/developers',
    '/developers/authentication',
    '/developers/conventions',
    '/developers/guides/webhooks',
    '/developers/reference',
    '/developers/changelog',
  ];

  it.each(PUBLIC_DOC_PATHS)('deja pasar %s sin usuario', async (path) => {
    mockUser = null;
    const res = await middleware(new NextRequest(`https://app.test${path}`));
    // Ni redirección a /login ni 401: la petición sigue su camino.
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('no cambia con sesión iniciada', async () => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      new NextRequest('https://app.test/developers/reference')
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('conserva el ?lang= del selector de idioma', async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest('https://app.test/developers/guides?lang=en')
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });
});

// ----------------------------------------------------------------
// s9.8 — aceptar invitación / fijar contraseña. Quien abre el enlace
// del correo ya tiene sesión cuando llega a /reset-password (la acaba
// de abrir /auth/callback) y todavía no tiene contraseña: mandarlo a
// /dashboard como a cualquier sesión que visita /login le saltaría el
// paso. Y sin sesión tampoco hay que mandarlo a /login: la página dice
// ella misma que el enlace caducó y ofrece pedir otro.
// ----------------------------------------------------------------

describe('middleware — /auth/callback y /reset-password (s9.8)', () => {
  const PATHS = [
    '/auth/callback?code=abc',
    '/auth/callback?token_hash=h&type=invite&next=/reset-password',
    '/auth/callback/complete?next=/reset-password',
    '/reset-password',
    '/reset-password?invite=tok&welcome=1',
  ];

  it.each(PATHS)('no redirige a quien ya tiene sesión: %s', async (path) => {
    mockUser = { id: 'user-1' };
    const res = await middleware(new NextRequest(`https://app.test${path}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it.each(PATHS)('tampoco manda a /login sin sesión: %s', async (path) => {
    mockUser = null;
    const res = await middleware(new NextRequest(`https://app.test${path}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('/forgot-password sigue mandando al dashboard a quien tiene sesión', async () => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      new NextRequest('https://app.test/forgot-password')
    );
    expect(res.headers.get('location')).toContain('/dashboard');
  });
});

// ============================================================
// s9.6: the path header for the onboarding gate of the (dashboard)
// layout. The middleware only forwards the path; it redirects nobody to
// /onboarding and consults no database for it.
// ============================================================
describe('middleware — onboarding path header (s9.6)', () => {
  const HEADER = 'x-wacrm-pathname';

  it.each(['/billing', '/billing/return', '/dashboard'])(
    'forwards %s to the layout',
    async (path) => {
      mockUser = { id: 'user-1' };
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status).toBe(200);
      expect(forwarded(res, HEADER)).toBe(path);
    }
  );

  it('overwrites a value the client sent', async () => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      new NextRequest('https://app.test/dashboard', {
        headers: { [HEADER]: '/billing' },
      })
    );
    expect(forwarded(res, HEADER)).toBe('/dashboard');
  });

  it.each([
    ['POST', '/api/whatsapp/webhook'],
    ['POST', '/api/billing/webhook'],
    ['GET', '/api/v1/me'],
    ['GET', '/api/automations/cron'],
    ['GET', '/api/platform/metrics'],
    ['GET', '/api/billing/status'],
  ])('never redirects %s %s to /onboarding', async (method, path) => {
    mockUser = { id: 'user-1' };
    const res = await middleware(
      new NextRequest(`https://app.test${path}`, { method })
    );
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });
});

describe('middleware — / es la landing (#1920)', () => {
  it.each(['/', '/login', '/robots.txt', '/sitemap.xml'])(
    'lets an anonymous visitor through %s without redirect',
    async (path) => {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
    }
  );

  it.each(['/crm-para-whatsapp', '/chatbot-ia-whatsapp', '/whatsapp-para-equipos-de-ventas'])(
    'lets %s through for anonymous and signed-in visitors (#1928)',
    async (path) => {
      for (const user of [null, { id: 'user-1' }]) {
        mockUser = user;
        const res = await middleware(new NextRequest(`https://app.test${path}`));
        expect(res.status).toBe(200);
        expect(res.headers.get('location')).toBeNull();
      }
    }
  );

  it('sends a signed-in user from / to /dashboard, keeping the rotated cookie', async () => {
    mockUser = { id: 'user-1' };
    refreshedCookies = [ROTATED];

    const res = await middleware(new NextRequest('https://app.test/'));

    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/dashboard');
    expect(location.search).toBe('');
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it('ignores ?invite= on /: it goes to /dashboard, not /join', async () => {
    mockUser = { id: 'user-1' };

    const res = await middleware(new NextRequest('https://app.test/?invite=abc'));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/dashboard');
  });
});
