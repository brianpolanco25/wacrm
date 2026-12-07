// POST /api/erp/provision — el ERP (crecebit-backend) pide workspace + API key
// para una de sus empresas. Servicio-a-servicio: autentica con
// ERP_PROVISIONING_KEY, no con sesión (por eso no pasa por /api/v1).

import { resolveInviteBaseUrl } from '@/lib/auth/invitations';
import { authCallbackUrl, RESET_PASSWORD_PATH } from '@/lib/auth/redirects';
import { fail, ok } from '@/lib/api/v1/respond';
import {
  checkErpServiceAuth,
  ERP_SCOPES,
  parseProvisionInput,
  provisionErpWorkspace,
} from '@/lib/erp/provision';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

const CONFLICTS: Record<string, string> = {
  email_in_other_workspace: 'That email is a member of another workspace',
  account_linked_elsewhere: 'That email owns a workspace linked to another ERP company',
};

export async function POST(request: Request) {
  const denied = checkErpServiceAuth(request);
  if (denied) return denied;

  try {
    const input = parseProvisionInput(await request.json().catch(() => null));
    if (!input) return fail('bad_request', 'Invalid body', 400);

    const limit = checkRateLimit(`erp:provision:${input.erpCompanyId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return fail('rate_limited', 'Rate limit exceeded', 429);

    const baseUrl = resolveInviteBaseUrl(request);
    const out = await provisionErpWorkspace(
      input,
      authCallbackUrl(baseUrl, { next: RESET_PASSWORD_PATH })
    );
    if (!out.ok) {
      return out.code === 'invite_failed'
        ? fail('invite_failed', 'Could not send the invitation', 502)
        : fail(out.code, CONFLICTS[out.code], 409);
    }
    return ok({
      account_id: out.accountId,
      base_url: baseUrl,
      api_key: out.apiKey,
      scopes: ERP_SCOPES,
      owner_invited: out.ownerInvited,
      created: out.created,
    });
  } catch (err) {
    console.error('[POST /api/erp/provision] failed:', err);
    return fail('internal', 'Internal server error', 500);
  }
}
