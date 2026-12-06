// Characterization tests for the 1.0 SQL keyword check. It is a fast,
// friendly first pass, NOT a security boundary: the queries in the
// "still allows" block below pass it on purpose, and the sandbox
// (server/services/sqlSandbox.js) is what blocks them. See rules.test.js and
// sandbox.test.js. A real parser and allowlists replace this in Week 9 (D7).

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isReadOnlyQuery } = require('../../server/services/sqlValidationService');

describe('isReadOnlyQuery: accepts read-only queries', () => {
  it.each([
    ['a plain SELECT', 'SELECT 1'],
    ['lowercase select', 'select id from programs'],
    ['a WITH ... SELECT', 'WITH p AS (SELECT id FROM programs) SELECT * FROM p'],
    ['one trailing semicolon', 'SELECT 1;'],
    ['a trailing semicolon followed by whitespace', 'SELECT 1;  \n'],
    ['leading -- comment lines', '-- explains the rule\n-- second line\nSELECT 1'],
    ['leading whitespace', '   \n\tSELECT 1'],
    ['column names that contain a forbidden word', 'SELECT updated_at, created_by FROM rules'],
  ])('accepts %s', (_label, sql) => {
    expect(isReadOnlyQuery(sql)).toEqual({ ok: true, reason: null });
  });
});

describe('isReadOnlyQuery: rejects', () => {
  it.each([
    ['an empty string', ''],
    ['whitespace only', '   \n '],
    ['a non-string', null],
  ])('%s', (_label, input) => {
    const result = isReadOnlyQuery(input);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/empty/i);
  });

  it('multiple statements', () => {
    const result = isReadOnlyQuery('SELECT 1; SELECT 2');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/multiple statements/i);
  });

  it.each([
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'GRANT',
    'REVOKE', 'CREATE', 'COPY', 'EXECUTE', 'CALL', 'MERGE', 'VACUUM', 'DO',
  ])('any query containing the keyword %s', (keyword) => {
    const result = isReadOnlyQuery(`SELECT 1 AS x WHERE false OR ${keyword.toLowerCase()} IS NULL`);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(keyword);
  });

  it('a data-modifying CTE', () => {
    expect(isReadOnlyQuery('WITH d AS (DELETE FROM rules RETURNING *) SELECT * FROM d').ok).toBe(false);
  });

  it('a statement that does not start with SELECT or WITH', () => {
    const result = isReadOnlyQuery('EXPLAIN SELECT 1');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/must start with SELECT/i);
  });
});

describe('isReadOnlyQuery still allows these; the sandbox blocks them', () => {
  // Security gaps in the keyword check. Each passes here and is denied by the
  // sandbox's read-only login (rules.test.js, sandbox.test.js).
  it('S1: allows reading password hashes from the users table', () => {
    expect(isReadOnlyQuery('SELECT email, password_hash FROM users').ok).toBe(true);
  });

  it('S1: allows reading the session store', () => {
    expect(isReadOnlyQuery('SELECT * FROM session').ok).toBe(true);
  });

  it('S2: allows pg_sleep, so a query can hold a connection indefinitely', () => {
    expect(isReadOnlyQuery('SELECT pg_sleep(600)').ok).toBe(true);
  });

  it('S3: allows side-effecting functions such as setval', () => {
    expect(isReadOnlyQuery("SELECT setval('rules_id_seq', 1)").ok).toBe(true);
  });

  it('S3: allows file-reading functions such as pg_read_file', () => {
    expect(isReadOnlyQuery("SELECT pg_read_file('PG_VERSION')").ok).toBe(true);
  });

  it('allows a close-paren payload that would escape a LIMIT wrapper', () => {
    expect(isReadOnlyQuery('SELECT * FROM flagged_items) x --').ok).toBe(true);
  });
});

describe('isReadOnlyQuery: usability gaps (fixed with the parser in Week 9)', () => {
  // These are safe but rejected today.
  it('S4: rejects a harmless comment that contains the word "do"', () => {
    expect(isReadOnlyQuery('-- do not count archived rules\nSELECT 1').ok).toBe(false);
  });

  it('S4: rejects a semicolon inside a string literal', () => {
    expect(isReadOnlyQuery("SELECT * FROM internal_notes WHERE note LIKE '%;%'").ok).toBe(false);
  });

  it('S5: rejects a query that starts with a /* block comment */', () => {
    expect(isReadOnlyQuery('/* rule doc */ SELECT 1').ok).toBe(false);
  });
});
