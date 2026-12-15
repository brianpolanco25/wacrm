// DELETE /api/erp/provision/{erp_company_id} — revoca la clave del ERP.
// Idempotente: 204 con clave de servicio válida, haya o no enlace.

import { NextResponse } from 'next/server';

import { fail } from '@/lib/api/v1/respond';
import { checkErpServiceAuth, revokeErpKey } from '@/lib/erp/provision';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ erpCompanyId: string }> }
) {
  const auth = checkErpServiceAuth(request);
  if (auth instanceof Response) return auth;

  try {
    const { erpCompanyId } = await params;
    if (/^\d{1,20}$/.test(erpCompanyId)) await revokeErpKey(erpCompanyId, auth.source);
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    console.error('[DELETE /api/erp/provision] failed:', err);
    return fail('internal', 'Internal server error', 500);
  }
}
