// Organizations and memberships in the auth flow (D8, migration 003): login
// opens one organization, every request re-checks the user, the membership
// and the organization, and roles come from the membership, never users.role.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  app,
  pool,
  request,
  resetDb,
  createUser,
  createOrganization,
  addMembership,
  loginAs,
  createProgram,
  CSRF_HEADERS,
} = require('../helpers/server.cjs');

const GENERIC_LOGIN_ERROR = 'Invalid email or password';

beforeEach(resetDb);
afterAll(() => pool.end());

function login(user) {
  return request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });
}

async function lastAttemptSucceeded(email) {
  const { rows } = await pool.query(
    'SELECT success FROM login_attempts WHERE email = $1 ORDER BY id DESC LIMIT 1',
    [email]
  );
  return rows[0]?.success;
}

describe('login opens an organization', () => {
  it('returns the role and organization from the membership, and /me agrees', async () => {
    const org = await createOrganization({ slug: 'north-clinic', name: 'North Clinic' });
    const user = await createUser({ role: 'owner', organization: org });

    const res = await login(user);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      email: user.email,
      full_name: user.full_name,
      role: 'owner',
      organization: { name: 'North Clinic', slug: 'north-clinic' },
    });

    const agent = await loginAs(user);
    const me = await agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body).toEqual(res.body);
  });

  const refusals = [
    ['has no membership at all', { organization: null }],
    ['has only a deactivated membership', { membershipActive: false }],
    ['belongs only to a deactivated organization', 'inactive-org'],
  ];
  for (const [name, options] of refusals) {
    it(`refuses a user who ${name}, with the generic error and no session`, async () => {
      const user = options === 'inactive-org'
        ? await createUser({ organization: await createOrganization({ isActive: false }) })
        : await createUser(options);

      const res = await login(user);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: GENERIC_LOGIN_ERROR });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await lastAttemptSucceeded(user.email)).toBe(false);
    });
  }

  it('skips an inactive earlier membership and opens the active one', async () => {
    const orgA = await createOrganization();
    const orgB = await createOrganization();
    const user = await createUser({ organization: orgA, membershipActive: false });
    await addMembership(user, orgB, { role: 'owner' });

    const res = await login(user);
    expect(res.status).toBe(200);
    expect(res.body.organization.slug).toBe(orgB.slug);
    expect(res.body.role).toBe('owner');
    expect(await lastAttemptSucceeded(user.email)).toBe(true);

    const agent = await loginAs(user);
    const me = await agent.get('/api/auth/me');
    expect(me.body.organization.slug).toBe(orgB.slug);
  });

  it('skips an earlier membership in a deactivated organization and opens the active one', async () => {
    const closed = await createOrganization({ isActive: false });
    const open = await createOrganization();
    const user = await createUser({ organization: closed, role: 'owner' });
    await addMembership(user, open, { role: 'analyst' });

    const res = await login(user);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'analyst', organization: { slug: open.slug } });
  });

  it('opens the oldest active membership when there are several', async () => {
    const first = await createOrganization();
    const second = await createOrganization();
    const user = await createUser({ organization: first });
    await addMembership(user, second, { role: 'owner' });

    const res = await login(user);
    expect(res.body.organization.slug).toBe(first.slug);
    expect(res.body.role).toBe('analyst');
  });

  // Age decides, not organization id or insertion order.
  it('opens the oldest membership even when it is in the newer organization, or was inserted later', async () => {
    const lowId = await createOrganization();
    const highId = await createOrganization();
    const user = await createUser({ organization: highId, role: 'owner' });
    await addMembership(user, lowId, { role: 'analyst' });

    let res = await login(user);
    expect(res.body).toMatchObject({ role: 'owner', organization: { slug: highId.slug } });

    // Backdate the later-inserted membership: now it is the oldest.
    await pool.query(
      "UPDATE organization_memberships SET created_at = now() - interval '1 day' WHERE user_id = $1 AND organization_id = $2",
      [user.id, lowId.id]
    );
    res = await login(user);
    expect(res.body).toMatchObject({ role: 'analyst', organization: { slug: lowId.slug } });
  });
});

describe('every request re-checks the membership', () => {
  // Each case gets two separate sessions: one checked with /me first, one with
  // a protected route first. requireAuth destroys a refused session, so
  // checking both on one session would let the second pass for the wrong reason.
  const lockouts = [
    ['the membership is deactivated', (user) =>
      pool.query('UPDATE organization_memberships SET is_active = false WHERE user_id = $1', [user.id])],
    ['the membership is removed', (user) =>
      pool.query('DELETE FROM organization_memberships WHERE user_id = $1', [user.id])],
    ['the organization is deactivated', (user) =>
      pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [user.organization.id])],
    ['the session has no organization (a session from before migration 003)', (user) =>
      pool.query(
        `UPDATE session SET sess = (sess::jsonb - 'organizationId')::json WHERE sess->>'userId' = $1::text`,
        [user.id]
      )],
  ];

  for (const [name, change] of lockouts) {
    it(`locks the user out on the next request when ${name}`, async () => {
      const user = await createUser();
      const meAgent = await loginAs(user);
      const routeAgent = await loginAs(user);
      expect((await meAgent.get('/api/auth/me')).status).toBe(200);
      expect((await routeAgent.get('/api/programs')).status).toBe(200);

      await change(user);

      const me = await meAgent.get('/api/auth/me');
      expect(me.status).toBe(401);
      expect(me.body).toEqual({ error: 'Authentication required' });
      expect((await routeAgent.get('/api/programs')).status).toBe(401);
      // The refused session is gone, not just refused once.
      expect((await meAgent.get('/api/auth/me')).status).toBe(401);
    });
  }

  // The organization is chosen only at login. Losing access to it must not
  // silently move the session to another organization the user belongs to
  // (where they might even be an owner).
  const otherMembershipLockouts = [
    ['their membership in the session organization is deactivated', (user, org) =>
      pool.query('UPDATE organization_memberships SET is_active = false WHERE user_id = $1 AND organization_id = $2', [user.id, org.id])],
    ['the session organization is deactivated', (user, org) =>
      pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [org.id])],
  ];
  for (const [name, change] of otherMembershipLockouts) {
    it(`logs the user out, rather than switching organization, when ${name}`, async () => {
      const sessionOrg = await createOrganization();
      const otherOrg = await createOrganization();
      const user = await createUser({ role: 'analyst', organization: sessionOrg });
      await addMembership(user, otherOrg, { role: 'owner' });
      const meAgent = await loginAs(user);
      const routeAgent = await loginAs(user);
      expect((await meAgent.get('/api/auth/me')).body.organization.slug).toBe(sessionOrg.slug);

      await change(user, sessionOrg);

      expect((await meAgent.get('/api/auth/me')).status).toBe(401);
      expect((await routeAgent.get('/api/programs')).status).toBe(401);
      // Logging in again opens the organization they still belong to.
      const again = await login(user);
      expect(again.body).toMatchObject({ role: 'owner', organization: { slug: otherOrg.slug } });
    });
  }

  it('also locks out a deactivated user on /me (same check as protected routes)', async () => {
    const user = await createUser();
    const agent = await loginAs(user);
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [user.id]);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
  });
});

describe('roles come from the membership in the session organization', () => {
  // The program is in the organization the session opened. /me names it by
  // slug only (D15), so look its id up.
  async function ruleInReview(agent) {
    const me = await agent.get('/api/auth/me');
    const { rows: [organization] } = await pool.query(
      'SELECT id FROM organizations WHERE slug = $1',
      [me.body.organization.slug]
    );
    const program = await createProgram({ organization });
    const created = await agent.post('/api/rules').send({ programId: program.public_id, name: 'Rule', sqlQuery: 'SELECT 1' });
    expect(created.status).toBe(201);
    const submitted = await agent.post(`/api/rules/${created.body.id}/submit-for-review`);
    expect(submitted.status).toBe(200);
    return created.body;
  }

  it('gives an owner of one organization only analyst rights in a session for another', async () => {
    const analystOrg = await createOrganization();
    const ownerOrg = await createOrganization();
    // The analyst membership is older, so login opens analystOrg.
    const user = await createUser({ role: 'analyst', organization: analystOrg });
    await addMembership(user, ownerOrg, { role: 'owner' });
    // users.role is deprecated: setting it must grant nothing.
    await pool.query("UPDATE users SET role = 'owner' WHERE id = $1", [user.id]);

    const agent = await loginAs(user);
    expect((await agent.get('/api/auth/me')).body).toMatchObject({ role: 'analyst', organization: { slug: analystOrg.slug } });

    const rule = await ruleInReview(agent);
    const res = await agent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved' });
    expect(res.status).toBe(403);
  });

  it('lets an owner membership use owner-only routes (control for the test above)', async () => {
    const owner = await createUser({ role: 'owner' });
    const agent = await loginAs(owner);
    const rule = await ruleInReview(agent);
    const res = await agent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved' });
    expect(res.status).toBe(201);
  });

  it('applies a role change on the next request, without logging in again', async () => {
    const user = await createUser({ role: 'owner' });
    const agent = await loginAs(user);
    await pool.query("UPDATE organization_memberships SET role = 'analyst' WHERE user_id = $1", [user.id]);

    const rule = await ruleInReview(agent);
    expect((await agent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved' })).status).toBe(403);
  });
});
