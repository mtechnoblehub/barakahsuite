import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, type Platform } from './platform-helpers.js';

let P: Platform;

beforeAll(async () => {
  P = await bootPlatform();
}, 30_000);

afterAll(async () => {
  await P?.close();
});

describe('Financier-scoped admin access', () => {
  it('restricts a financier to explicitly assigned businesses only and revokes immediately', async () => {
    const admin = await P.staff('super_admin', 'Super Admin');
    const financier = await P.staff('financier', 'Jaiz Financier');
    const financierId = (
      await P.pool.query(`SELECT id FROM platform_users WHERE email = $1`, [financier.s.email])
    ).rows[0].id as string;

    const compA = await P.business(`Assigned FinCo A ${Date.now()}`, { confirm: true });
    const compB = await P.business(`Private FinCo B ${Date.now()}`, { confirm: true });

    // Before any assignment: financier sees 0 companies and is blocked from platform-wide endpoints
    const emptyList = await P.get(financier.token, '/admin/companies').expect(200);
    expect(emptyList.body.companies).toHaveLength(0);
    expect(emptyList.body.counts.all).toBe(0);

    await P.get(financier.token, '/admin/overview').expect(403);
    await P.get(financier.token, '/admin/companies/alerts').expect(403);
    await P.get(financier.token, '/admin/companies/export').expect(403);
    await P.get(financier.token, `/admin/companies/${compA.id}`).expect(403);
    await P.get(financier.token, `/admin/companies/${compA.id}/financial-records`).expect(403);

    // Admin lists available financiers and assigns Company A only
    const finList = await P.get(admin.token, '/admin/financiers').expect(200);
    expect(finList.body.financiers.some((f: { id: string }) => f.id === financierId)).toBe(true);

    const assigned = await P.post(admin.token, `/admin/companies/${compA.id}/financiers`)
      .send({ financierStaffId: financierId, notes: 'Murabaha working capital due diligence' })
      .expect(201);
    const assignmentId = assigned.body.id as string;

    // Financier now sees ONLY Company A
    const listAfter = await P.get(financier.token, '/admin/companies').expect(200);
    expect(listAfter.body.companies.map((c: { id: string }) => c.id)).toEqual([compA.id]);
    expect(listAfter.body.counts.all).toBe(1);

    // Company A detail, financial records, activity & Amanah standing all succeed
    await P.get(financier.token, `/admin/companies/${compA.id}`).expect(200);
    await P.get(financier.token, `/admin/companies/${compA.id}/financial-records`).expect(200);
    await P.get(financier.token, `/admin/companies/${compA.id}/activity?section=events`).expect(
      200,
    );
    await P.get(financier.token, `/admin/funding/amanah/${compA.id}`).expect(200);

    // Company B remains strictly forbidden
    await P.get(financier.token, `/admin/companies/${compB.id}`).expect(403);
    await P.get(financier.token, `/admin/companies/${compB.id}/financial-records`).expect(403);
    await P.get(financier.token, `/admin/funding/amanah/${compB.id}`).expect(403);

    // Global search returns Company A but never Company B
    const searchB = await P.get(
      financier.token,
      `/admin/search?q=${encodeURIComponent('Private FinCo B')}`,
    ).expect(200);
    expect(searchB.body.results).toHaveLength(0);

    const searchA = await P.get(
      financier.token,
      `/admin/search?q=${encodeURIComponent('Assigned FinCo A')}`,
    ).expect(200);
    expect(searchA.body.results.some((r: { id: string }) => r.id === compA.id)).toBe(true);

    // Admin revokes assignment -> access is revoked immediately
    await P.http
      .delete(`/admin/companies/${compA.id}/financiers/${assignmentId}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    await P.get(financier.token, `/admin/companies/${compA.id}`).expect(403);
    const listRevoked = await P.get(financier.token, '/admin/companies').expect(200);
    expect(listRevoked.body.companies).toHaveLength(0);
  });
});
