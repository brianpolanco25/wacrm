// POST /api/erp/login — el ERP (crecebit-backend) pide un enlace de acceso de un
// solo uso para que un usuario suyo entre a wacrm sin contraseña (feature 2018).
// Servicio-a-servicio: autentica con ERP_PROVISIONING_KEY, no con sesión.

import { resolveInviteBaseUrl } from '@/lib/auth/invitations';
import { fail, ok } from '@/lib/api/v1/respond';
import { checkErpServiceAuth, erpLoginLink, linkId, parseLoginInput } from '@/lib/erp/provision';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

const ERRORS = {
  not_linked: ['That ERP company is not linked to a workspace', 404],
  email_in_other_workspace: ['That email is not a member of the linked workspace', 409],
  no_seats: ['The workspace has no free seat for a new member', 409],
  login_failed: ['Could not create the sign-in link', 502],
} as const;

export async function POST(request: Request) {
  const auth = checkErpServiceAuth(request);
  if (auth instanceof Response) return auth;

  try {
    const input = parseLoginInput(await request.json().catch(() => null));
    if (!input) return fail('bad_request', 'Invalid body', 400);

    const limit = checkRateLimit(`erp:login:${linkId(auth.source, input.erpCompanyId)}`, RATE_LIMITS.adminAction);
    if (!limit.success) return fail('rate_limited', 'Rate limit exceeded', 429);

    const out = await erpLoginLink(input, resolveInviteBaseUrl(request), auth.source);
    if (!out.ok) {
      const [message, status] = ERRORS[out.code];
      return fail(out.code, message, status);
    }
    return ok({ url: out.url, created_member: out.createdMember });
  } catch (err) {
    console.error('[POST /api/erp/login] failed:', err);
    return fail('internal', 'Internal server error', 500);
  }
}
