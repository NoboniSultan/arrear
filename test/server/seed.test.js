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
    await createOrganization({ slug: 'other' });
    await expect(seed()).rejects.toThrow(/"demo" organization does not exist/);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM programs');
    expect(rows[0].n).toBe(0);
  });
});
