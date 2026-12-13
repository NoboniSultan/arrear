// db/createUser.js, the only way accounts are created: user and membership in
// one transaction, in the organization named by --org or the only one there is.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app, pool, request, resetDb, createOrganization, CSRF_HEADERS } = require('../helpers/server.cjs');
const { createAccount, parseArgs } = require('../../db/createUser.js');

const PASSWORD = 'a-long-enough-password';

beforeEach(resetDb);
afterAll(() => pool.end());

async function withClient(fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

const create = (options) => withClient((client) =>
  createAccount(client, { email: 'New.Person@Example.test ', password: PASSWORD, name: 'New Person', ...options }));

async function counts() {
  const { rows } = await pool.query(
    'SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM organization_memberships) AS memberships'
  );
  return rows[0];
}

describe('createAccount', () => {
  it('joins the only organization by default, with the given role, and the account can log in', async () => {
    const org = await createOrganization({ slug: 'demo' });

    const user = await create({ role: 'owner' });
    expect(user).toMatchObject({ email: 'new.person@example.test', full_name: 'New Person', role: 'owner', organization: 'demo' });

    const { rows } = await pool.query(
      'SELECT organization_id, role, is_active FROM organization_memberships WHERE user_id = $1',
      [user.id]
    );
    expect(rows).toEqual([{ organization_id: org.id, role: 'owner', is_active: true }]);

    const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS)
      .send({ email: 'new.person@example.test', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'owner', organization: { slug: 'demo' } });
  });

  it('defaults to analyst and leaves the deprecated users.role at its default', async () => {
    await createOrganization();
    const user = await create({});
    expect(user.role).toBe('analyst');
    const { rows } = await pool.query('SELECT role FROM users WHERE id = $1', [user.id]);
    expect(rows[0].role).toBe('analyst');
  });

  it('uses --org when there are several organizations, and requires it otherwise', async () => {
    await createOrganization({ slug: 'north' });
    const south = await createOrganization({ slug: 'south' });

    await expect(create({})).rejects.toThrow(/more than one active organization, so --org <slug> is required/);
    const user = await create({ orgSlug: 'south' });
    const { rows } = await pool.query('SELECT organization_id FROM organization_memberships WHERE user_id = $1', [user.id]);
    expect(rows).toEqual([{ organization_id: south.id }]);
  });

  it('ignores deactivated organizations when choosing the default, and refuses one by name', async () => {
    await createOrganization({ slug: 'closed', isActive: false });
    const open = await createOrganization({ slug: 'open' });

    const user = await create({});
    const { rows } = await pool.query('SELECT organization_id FROM organization_memberships WHERE user_id = $1', [user.id]);
    expect(rows).toEqual([{ organization_id: open.id }]);

    await expect(create({ email: 'other@example.test', orgSlug: 'closed' })).rejects.toThrow(/"closed" is deactivated/);

    await pool.query("UPDATE organizations SET is_active = false WHERE slug = 'open'");
    await expect(create({ email: 'third@example.test' })).rejects.toThrow(/Every organization is deactivated/);
  });

  it('refuses when there is no organization, or the slug is unknown, and writes nothing', async () => {
    await expect(create({})).rejects.toThrow(/There are no organizations/);
    await createOrganization({ slug: 'demo' });
    await expect(create({ orgSlug: 'nope' })).rejects.toThrow(/No organization with slug "nope"/);
    expect(await counts()).toEqual({ users: 0, memberships: 0 });
  });

  it('rejects bad input before writing anything', async () => {
    await createOrganization();
    await expect(create({ role: 'reviewer' })).rejects.toThrow(/Invalid --role "reviewer"/);
    await expect(create({ password: 'short' })).rejects.toThrow(/at least 8 characters/);
    await expect(create({ name: undefined })).rejects.toThrow(/are all required/);
    expect(await counts()).toEqual({ users: 0, memberships: 0 });
  });

  it('refuses a duplicate email (after normalizing it)', async () => {
    await createOrganization();
    await create({});
    await expect(create({ email: '  NEW.person@example.TEST' })).rejects.toThrow(/already exists/);
    expect(await counts()).toEqual({ users: 1, memberships: 1 });
  });

  it('leaves no user behind when the membership insert fails', async () => {
    await createOrganization();
    const failing = await withClient(async (client) => {
      const query = client.query.bind(client);
      client.query = (text, ...rest) =>
        typeof text === 'string' && text.startsWith('INSERT INTO organization_memberships')
          ? Promise.reject(new Error('simulated failure'))
          : query(text, ...rest);
      try {
        return await createAccount(client, { email: 'x@example.test', password: PASSWORD, name: 'X' })
          .then(() => null, (err) => err);
      } finally {
        client.query = query;
      }
    });
    expect(failing.message).toBe('simulated failure');
    expect(await counts()).toEqual({ users: 0, memberships: 0 });
  });
});

describe('parseArgs', () => {
  it('reads --flag value pairs', () => {
    expect(parseArgs(['--email', 'a@b.test', '--org', 'demo', '--role', 'owner'])).toEqual({
      email: 'a@b.test', org: 'demo', role: 'owner',
    });
  });
});
