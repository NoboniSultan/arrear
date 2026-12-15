// db/seed.js: every seeded row belongs to the "demo" organization.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pool, resetDb, createOrganization } = require('../helpers/server.cjs');
const { seed } = require('../../db/seed.js');

const ORG_DATA_TABLES = [
  'audit_events', 'criteria_checklist', 'flagged_items', 'internal_notes',
  'programs', 'rule_set_changes', 'rule_versions', 'rules',
];

beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterAll(async () => {
  vi.restoreAllMocks();
  await pool.end();
});

describe('db/seed.js', () => {
  it('puts every row in the "demo" organization, even when another organization exists', async () => {
    const demo = await createOrganization({ slug: 'demo' });
    // With a second organization the transitional trigger refuses rows without
    // organization_id, so this also proves the seed stamps every insert itself.
    await createOrganization({ slug: 'other' });

    await seed();

    for (const table of ORG_DATA_TABLES) {
      const { rows } = await pool.query(
        `SELECT organization_id, count(*)::int AS n FROM ${table} GROUP BY organization_id`
      );
      expect({ table, rows }).toEqual({ table, rows: [{ organization_id: demo.id, n: expect.any(Number) }] });
      expect(rows[0].n).toBeGreaterThan(0);
    }
  });

  it('fails, changing nothing, when "demo" does not exist', async () => {
    const other = await createOrganization({ slug: 'other' });
    // Rows the seed's TRUNCATE would remove if it ran before the check (or
    // outside the transaction).
    const { rows: [program] } = await pool.query(
      "INSERT INTO programs (organization_id, name, full_name) VALUES ($1, 'KEEP', 'Keep me') RETURNING id",
      [other.id]
    );
    await pool.query(
      `INSERT INTO flagged_items (organization_id, program_id, patient_ref, title) VALUES ($1, $2, 'SYN-0001', 'Keep')`,
      [other.id, program.id]
    );

    await expect(seed()).rejects.toThrow(/"demo" organization does not exist/);

    const { rows } = await pool.query(
      'SELECT (SELECT count(*)::int FROM programs) AS programs, (SELECT count(*)::int FROM flagged_items) AS items, ' +
        '(SELECT count(*)::int FROM rules) AS rules'
    );
    expect(rows).toEqual([{ programs: 1, items: 1, rules: 0 }]);
  });
});
