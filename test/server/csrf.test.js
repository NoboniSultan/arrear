// CSRF protection (middleware/requireCsrfHeader.js). Its own file so this
// process can start with ALLOWED_ORIGIN set, as in production, to test CORS
// preflights.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const FRONTEND = 'https://arrear-frontend.example';
const ATTACKER = 'https://evil.example';
process.env.ALLOWED_ORIGIN = FRONTEND;

const require = createRequire(import.meta.url);
const { app, pool, request, resetDb, createUser, loginAs, createProgram, CSRF_HEADERS } = require('../helpers/server.cjs');
const { CSRF_HEADER } = require('../../server/middleware/requireCsrfHeader.js');

afterAll(() => pool.end());
beforeEach(resetDb);

// Every [method, path] the app serves, read from Express's own routing table,
// with :params filled in. A route added later is checked without editing this.
function allRoutes() {
  const routes = [];
  const add = (prefix, route) => {
    for (const method of Object.keys(route.methods)) {
      routes.push([method.toUpperCase(), (prefix + route.path).replace(/:\w+/g, '1')]);
    }
  };
  for (const layer of app._router.stack) {
    if (layer.route) add('', layer.route);
    if (layer.name === 'router') {
      // Express 4 keeps a mount path only as a regexp, e.g. /^\/api\/rules\/?(?=\/|$)/i
      const prefix = layer.regexp.source.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
      for (const inner of layer.handle.stack) if (inner.route) add(prefix, inner.route);
    }
  }
  return routes;
}

// Logs in (with the header, like the real frontend) and returns just the
// session cookie: what a browser would attach to a cross-site request.
async function sessionCookie(user) {
  const res = await request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
  // The cookie really is a working session.
  expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
  return cookie;
}

const UNSAFE = allRoutes().filter(([method]) => !['GET', 'HEAD', 'OPTIONS'].includes(method));

describe('every route that changes data needs the CSRF header', () => {
  it('finds the routes to check', () => {
    expect(UNSAFE.length).toBeGreaterThanOrEqual(13);
    expect(UNSAFE).toContainEqual(['POST', '/api/auth/login']);
    expect(UNSAFE).toContainEqual(['POST', '/api/rules/1/archive']);
  });

  it.each(UNSAFE)('%s %s without the header: 403, even when logged in', async (method, path) => {
    // The session cookie but no CSRF header, as a cross-site form would send it.
    const cookie = await sessionCookie(await createUser({ role: 'owner' }));
    const res = await request(app)[method.toLowerCase()](path).set('Cookie', cookie).send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(`Missing ${CSRF_HEADER} header`);
  });
});

describe('a refused request changes nothing', () => {
  let owner;
  let agent;
  let cookie;
  beforeEach(async () => {
    owner = await createUser({ role: 'owner' });
    agent = await loginAs(owner);
    cookie = await sessionCookie(owner);
  });

  it('a cross-site form POST cannot archive a rule', async () => {
    const program = await createProgram();
    const rule = (await agent.post('/api/rules').send({ programId: program.public_id, name: 'R', sqlQuery: 'SELECT 1' })).body;

    const res = await request(app)
      .post(`/api/rules/${rule.id}/archive`)
      .set('Cookie', cookie)
      .type('form')
      .send('x=1');
    expect(res.status).toBe(403);

    const { rows } = await pool.query('SELECT status FROM rules WHERE public_id = $1', [rule.id]);
    expect(rows[0].status).toBe('draft');
  });

  it('logout without the header keeps the session', async () => {
    expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(403);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
  });

  it('login without the header does not log in', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: owner.email, password: owner.password });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a header with the wrong value is refused', async () => {
    const res = await request(app).post('/api/auth/logout').set('Cookie', cookie).set(CSRF_HEADER, 'yes');
    expect(res.status).toBe(403);
  });
});

describe('what still works', () => {
  it('reads (GET) do not need the header', async () => {
    const agentWithoutHeader = request.agent(app);
    const user = await createUser();
    await agentWithoutHeader.post('/api/auth/login').set(CSRF_HEADERS).send({ email: user.email, password: user.password });
    expect((await agentWithoutHeader.get('/api/programs')).status).toBe(200);
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  it('requests with the header work as before', async () => {
    const agent = await loginAs(await createUser());
    expect((await agent.post('/api/auth/logout')).status).toBe(200);
  });
});

describe('CORS preflight', () => {
  const preflight = (origin) =>
    request(app)
      .options('/api/rules/1/archive')
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', `content-type,${CSRF_HEADER.toLowerCase()}`);

  it('lets the frontend send the CSRF header', async () => {
    const res = await preflight(FRONTEND);
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain(CSRF_HEADER.toLowerCase());
  });

  it('never approves another origin, so the browser refuses to send its request', async () => {
    const res = await preflight(ATTACKER);
    expect(res.headers['access-control-allow-origin']).not.toBe(ATTACKER);
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('allows only the headers the frontend uses, whatever the browser asks for', async () => {
    const res = await request(app)
      .options('/api/rules/1/archive')
      .set('Origin', FRONTEND)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', `content-type,${CSRF_HEADER.toLowerCase()},x-something-else`);
    const allowed = res.headers['access-control-allow-headers'].toLowerCase().split(',').map((h) => h.trim()).sort();
    expect(allowed).toEqual(['content-type', CSRF_HEADER.toLowerCase()].sort());
  });
});
