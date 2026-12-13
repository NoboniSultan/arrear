// Integration tests for session auth: real Express app, real Postgres
// (arrear_test), real bcrypt and session store. Nothing is mocked.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app, pool, request, resetDb, createUser, loginAs, CSRF_HEADERS } = require('../helpers/server.cjs');

const GENERIC_LOGIN_ERROR = 'Invalid email or password';

beforeEach(resetDb);
afterAll(() => pool.end());

describe('POST /api/auth/login', () => {
  it('logs in with valid credentials, returns the safe user fields, and sets the session cookie', async () => {
    const user = await createUser({ role: 'owner' });

    const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: 'owner',
      organization: { id: user.organization.id, name: user.organization.name, slug: user.organization.slug },
    });
    expect(res.body).not.toHaveProperty('password_hash');
    expect(res.headers['set-cookie'].join(';')).toMatch(/arrear\.sid=.*HttpOnly/);
  });

  it('normalizes the email (case and surrounding whitespace)', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/api/auth/login')
      .set(CSRF_HEADERS)
      .send({ email: `  ${user.email.toUpperCase()} `, password: user.password });
    expect(res.status).toBe(200);
  });

  it('returns the same generic 401 for a wrong password and an unknown email', async () => {
    const user = await createUser();

    const wrongPassword = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: 'nope' });
    const unknownEmail = await request(app)
      .post('/api/auth/login')
      .set(CSRF_HEADERS)
      .send({ email: 'nobody@example.test', password: user.password });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual({ error: GENERIC_LOGIN_ERROR });
    expect(unknownEmail.body).toEqual({ error: GENERIC_LOGIN_ERROR });
    expect(wrongPassword.headers['set-cookie']).toBeUndefined();
  });

  it('refuses a deactivated account with the same generic error', async () => {
    const user = await createUser({ isActive: false });
    const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: GENERIC_LOGIN_ERROR });
  });

  it('returns 400 when email or password is missing or not a string', async () => {
    for (const body of [{}, { email: 'a@example.test' }, { password: 'x' }, { email: ['a'], password: 'x' }]) {
      const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send(body);
      expect(res.status).toBe(400);
    }
  });

  it('records every attempt in login_attempts', async () => {
    const user = await createUser();
    await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: 'wrong' });
    await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });

    const { rows } = await pool.query(
      'SELECT success FROM login_attempts WHERE email = $1 ORDER BY id',
      [user.email]
    );
    expect(rows.map((r) => r.success)).toEqual([false, true]);
  });

  it('rate-limits after 5 attempts per IP + email in the window', async () => {
    const user = await createUser();
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: 'wrong' });
      expect(res.status).toBe(401);
    }

    // Even the correct password is refused once the limit is hit.
    const blocked = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/too many login attempts/i);
  });
});

describe('session lifecycle', () => {
  it('rejects protected routes without a session', async () => {
    const res = await request(app).get('/api/programs');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Authentication required' });
  });

  it('keeps /api/health public', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
  });

  it('returns the current user from /api/auth/me once logged in', async () => {
    const user = await createUser();
    const agent = await loginAs(user);

    const res = await agent.get('/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.email).toBe(user.email);
  });

  it('returns 401 from /api/auth/me without a session', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  it('ends the session on logout', async () => {
    const user = await createUser();
    const agent = await loginAs(user);
    expect((await agent.get('/api/programs')).status).toBe(200);

    const logout = await agent.post('/api/auth/logout');
    expect(logout.status).toBe(200);

    expect((await agent.get('/api/programs')).status).toBe(401);
  });

  it('locks out a user who is deactivated mid-session on their very next request', async () => {
    const user = await createUser();
    const agent = await loginAs(user);
    expect((await agent.get('/api/programs')).status).toBe(200);

    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [user.id]);

    expect((await agent.get('/api/programs')).status).toBe(401);
  });

  it('issues a new session id on login (session fixation defence)', async () => {
    const user = await createUser();
    const agent = request.agent(app).set(CSRF_HEADERS);

    const first = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });
    const second = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });

    const sid = (res) => res.headers['set-cookie'][0].split(';')[0];
    expect(sid(first)).not.toEqual(sid(second));
  });
});

describe('test helpers', () => {
  it('resetDb keeps the migrations record', async () => {
    const { rows } = await pool.query('SELECT name FROM pgmigrations');
    expect(rows.map((r) => r.name)).toContain('001_baseline');
  });
});
