const pool = require('../config/db');
const { organizationIdOf } = require('./scope');
const { NOTE_COLUMNS } = require('./internalNote');

// A null-prototype map, so a lookup like SORTABLE_COLUMNS.constructor finds
// nothing instead of an inherited property.
const SORTABLE_COLUMNS = Object.assign(Object.create(null), {
  estimated_dollar_value: 'fi.estimated_dollar_value',
  created_at: 'fi.created_at',
  patient_ref: 'fi.patient_ref',
});
const SORT_KEYS = Object.keys(SORTABLE_COLUMNS);

// Every query here is scoped to one organization (D14): the first argument is
// a Scope, and its organization is in every WHERE clause. The program join also
// matches on organization. The composite foreign key from migration 004
// already guarantees an item and its program share an organization; matching
// it here as well costs nothing.

// Rows are named by their public id (D15), in both directions: every id this
// module takes is a public id, and every id it returns is one. The integer ids
// stay inside SQL, for joins and ordering only.

// What the API returns for a flagged item. An explicit list, never fi.*, so a
// column added later (an integer id, organization_id) doesn't reach a
// response unless someone adds it here. ITEM_JOINS supplies p and r.
const ITEM_COLUMNS = `
  fi.public_id AS id, fi.patient_ref, p.public_id AS program_id, fi.title, fi.criteria_matched,
  fi.estimated_dollar_value, fi.status, fi.created_at, fi.submitted_at,
  fi.encounter_date, fi.provider, fi.claim_number, fi.submit_by_date, fi.assignee,
  fi.rule_set_version, fi.requires_second_review, r.public_id AS rule_id, fi.rule_version,
  fi.narrative, fi.sources, fi.raf_delta, fi.plan_benchmark_annual, fi.months_remaining_in_year,
  fi.contract_share_pct, fi.as_submitted_code, fi.as_submitted_description, fi.as_submitted_raf,
  fi.proposed_code, fi.proposed_description, fi.proposed_raf,
  p.name AS program_name, p.full_name AS program_full_name`;

// rule_id may be NULL (items that predate rules), hence the LEFT JOIN.
const ITEM_JOINS = `
  JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
  LEFT JOIN rules r ON r.id = fi.rule_id AND r.organization_id = fi.organization_id`;

const CHECKLIST_COLUMNS = `
  c.public_id AS id, fi.public_id AS flagged_item_id, c.criterion, c.evidence_found,
  c.source_label, c.met, c.sort_order`;

// EPIC CLARITY INTEGRATION POINT: getAll/getById currently read rows that
// db/seed.js inserted with synthetic data. Once Clarity access exists, the
// write path that populates flagged_items will move to a scheduled sync
// job — this model's read queries should be able to stay the same.

// Filters arrive already validated by the controller (numbers are numbers,
// strings are strings, pageSize is capped).
async function getAll(scope, {
  program,
  status,
  assignee,
  minValue,
  days,
  deadlineDays,
  sort = 'created_at',
  order = 'desc',
  page = 1,
  pageSize = 10,
} = {}) {
  const values = [organizationIdOf(scope)];
  const conditions = ['fi.organization_id = $1'];

  if (program) {
    values.push(program);
    conditions.push(`p.name = $${values.length}`);
  }
  if (status) {
    const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length) {
      values.push(statuses);
      conditions.push(`fi.status = ANY($${values.length})`);
    }
  }
  if (assignee) {
    if (assignee === 'unassigned') {
      conditions.push('fi.assignee IS NULL');
    } else {
      values.push(assignee);
      conditions.push(`fi.assignee = $${values.length}`);
    }
  }
  // `!== undefined`, not truthiness: minValue=0 still excludes items with no
  // estimate, as it always has.
  if (minValue !== undefined) {
    values.push(minValue);
    conditions.push(`fi.estimated_dollar_value >= $${values.length}`);
  }
  if (days !== undefined) {
    values.push(days);
    conditions.push(`fi.created_at >= now() - make_interval(days => $${values.length})`);
  }
  if (deadlineDays !== undefined) {
    values.push(deadlineDays);
    conditions.push(`fi.submit_by_date <= now() + make_interval(days => $${values.length})`);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const sortColumn = SORTABLE_COLUMNS[sort] || SORTABLE_COLUMNS.created_at;
  const sortOrder = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const countResult = await pool.query(
    `
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE fi.status IN ('new', 'reviewed'))::int AS open_count,
           coalesce(sum(fi.estimated_dollar_value) FILTER (WHERE fi.status IN ('new', 'reviewed')), 0) AS open_value
    FROM flagged_items fi
    JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
    ${where}
    `,
    values
  );

  const offset = (page - 1) * pageSize;
  values.push(pageSize, offset);

  // fi.id breaks ties, so paging is stable when sort values repeat.
  const { rows } = await pool.query(
    `
    SELECT ${ITEM_COLUMNS}
    FROM flagged_items fi
    ${ITEM_JOINS}
    ${where}
    ORDER BY ${sortColumn} ${sortOrder}, fi.id ${sortOrder}
    LIMIT $${values.length - 1} OFFSET $${values.length}
    `,
    values
  );

  return {
    items: rows,
    total: countResult.rows[0].total,
    openCount: countResult.rows[0].open_count,
    openValue: Number(countResult.rows[0].open_value),
    page,
    pageSize,
  };
}

async function getOldestUnworked(scope, limit = 5) {
  const { rows } = await pool.query(
    `
    SELECT ${ITEM_COLUMNS}
    FROM flagged_items fi
    ${ITEM_JOINS}
    WHERE fi.organization_id = $1 AND fi.status IN ('new', 'reviewed')
    ORDER BY fi.created_at ASC, fi.id ASC
    LIMIT $2
    `,
    [organizationIdOf(scope), limit]
  );
  return rows;
}

// null when the item doesn't exist or belongs to another organization: the
// caller can't tell the two apart, and answers 404 for both. `id` is a public id.
async function getById(scope, id) {
  const organizationId = organizationIdOf(scope);
  const { rows } = await pool.query(
    `
    SELECT ${ITEM_COLUMNS}
    FROM flagged_items fi
    ${ITEM_JOINS}
    WHERE fi.public_id = $1 AND fi.organization_id = $2
    `,
    [id, organizationId]
  );
  const item = rows[0];
  if (!item) return null;

  // The item is the caller's, so its children are too (composite foreign
  // keys). Each child query still names the organization, so none of them is
  // safe only because of the check above. Each reaches its rows through the
  // item's public id, so the item's integer id is never needed out here.
  // review_log has no organization_id column yet (D13), so it is scoped
  // through its flagged item alone.
  const [checklistResult, auditEventsResult, reviewLogResult, notesResult, positionResult] = await Promise.all([
    pool.query(
      `
      SELECT ${CHECKLIST_COLUMNS}
      FROM criteria_checklist c
      JOIN flagged_items fi ON fi.id = c.flagged_item_id AND fi.organization_id = c.organization_id
      WHERE fi.public_id = $1 AND fi.organization_id = $2
      ORDER BY c.sort_order ASC, c.id ASC
      `,
      [id, organizationId]
    ),
    pool.query(
      `
      SELECT ae.description, ae.actor, ae.occurred_at
      FROM audit_events ae
      JOIN flagged_items fi ON fi.id = ae.flagged_item_id AND fi.organization_id = ae.organization_id
      WHERE fi.public_id = $1 AND fi.organization_id = $2
      ORDER BY ae.occurred_at ASC, ae.id ASC
      `,
      [id, organizationId]
    ),
    pool.query(
      `
      SELECT rl.reviewer, rl.action, rl.timestamp
      FROM review_log rl
      JOIN flagged_items fi ON fi.id = rl.flagged_item_id
      WHERE fi.public_id = $1 AND fi.organization_id = $2
      ORDER BY rl.timestamp ASC, rl.id ASC
      `,
      [id, organizationId]
    ),
    pool.query(
      `
      SELECT ${NOTE_COLUMNS}
      FROM internal_notes n
      JOIN flagged_items fi ON fi.id = n.flagged_item_id AND fi.organization_id = n.organization_id
      WHERE fi.public_id = $1 AND fi.organization_id = $2
      ORDER BY n.created_at ASC, n.id ASC
      `,
      [id, organizationId]
    ),
    // "Item 3 of 40" and the previous/next arrows, over this organization's
    // items only, oldest first. The neighbours are public ids, so the client
    // never has to guess an id (D15).
    pool.query(
      `
      SELECT position, total, prev_id, next_id FROM (
        SELECT public_id,
               row_number() OVER w AS position,
               count(*) OVER () AS total,
               lag(public_id) OVER w AS prev_id,
               lead(public_id) OVER w AS next_id
        FROM flagged_items
        WHERE organization_id = $2
        WINDOW w AS (ORDER BY created_at ASC, id ASC)
      ) ranked
      WHERE ranked.public_id = $1
      `,
      [id, organizationId]
    ),
  ]);

  const reviewActionLabels = {
    reviewed: 'Reviewed',
    submitted: 'Submitted',
    rejected: 'Rejected',
    needs_info: 'More info requested',
  };

  const auditTrail = [
    ...auditEventsResult.rows.map((e) => ({
      description: e.description,
      actor: e.actor,
      occurredAt: e.occurred_at,
    })),
    ...reviewLogResult.rows.map((r) => ({
      description: `${reviewActionLabels[r.action] || r.action} by ${r.reviewer}`,
      actor: r.reviewer,
      occurredAt: r.timestamp,
    })),
    ...notesResult.rows.map((n) => ({
      description: `Note added by ${n.author}`,
      actor: n.author,
      occurredAt: n.created_at,
    })),
  ].sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt));

  if (item.status === 'new' || item.status === 'reviewed') {
    const lastEventAt = auditTrail.length ? new Date(auditTrail[auditTrail.length - 1].occurredAt) : new Date(item.created_at);
    const daysOpen = Math.max(0, Math.floor((Date.now() - lastEventAt.getTime()) / 86400000));
    auditTrail.push({ description: 'Awaiting your disposition', actor: null, occurredAt: null, pending: true, daysOpen });
  }

  const ranked = positionResult.rows[0];
  return {
    ...item,
    criteriaChecklist: checklistResult.rows,
    auditTrail,
    internalNotes: notesResult.rows,
    position: ranked ? Number(ranked.position) : null,
    totalCount: ranked ? Number(ranked.total) : null,
    prevId: ranked ? ranked.prev_id : null,
    nextId: ranked ? ranked.next_id : null,
  };
}

// Feed across all of the organization's items, backing the "Audit log" nav
// page. Merges the same three sources used per item in getById. Every branch
// is filtered by the flagged item's organization, and the two sources that
// have their own organization_id are filtered by it as well.
async function getGlobalAuditLog(scope, limit = 100) {
  const { rows } = await pool.query(
    `
    SELECT * FROM (
      SELECT 'detection' AS source, ae.description, ae.actor, ae.occurred_at AS at,
             fi.patient_ref, fi.public_id AS flagged_item_id, p.name AS program_name
      FROM audit_events ae
      JOIN flagged_items fi ON fi.id = ae.flagged_item_id
      JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
      WHERE fi.organization_id = $1 AND ae.organization_id = $1

      UNION ALL

      SELECT 'review', (initcap(rl.action) || ' by ' || rl.reviewer), rl.reviewer, rl.timestamp,
             fi.patient_ref, fi.public_id, p.name
      FROM review_log rl
      JOIN flagged_items fi ON fi.id = rl.flagged_item_id
      JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
      WHERE fi.organization_id = $1

      UNION ALL

      SELECT 'note', ('Note added by ' || n.author), n.author, n.created_at,
             fi.patient_ref, fi.public_id, p.name
      FROM internal_notes n
      JOIN flagged_items fi ON fi.id = n.flagged_item_id
      JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
      WHERE fi.organization_id = $1 AND n.organization_id = $1
    ) feed
    ORDER BY at DESC
    LIMIT $2
    `,
    [organizationIdOf(scope), limit]
  );
  return rows;
}

// null when the item doesn't exist in the caller's organization. Returns the
// item in the same shape as the list.
async function updateStatus(scope, id, status) {
  const setSubmittedAt = status === 'submitted' ? ', submitted_at = now()' : '';
  const { rows } = await pool.query(
    `
    WITH updated AS (
      UPDATE flagged_items SET status = $1${setSubmittedAt}
       WHERE public_id = $2 AND organization_id = $3
      RETURNING *
    )
    SELECT ${ITEM_COLUMNS}
    FROM updated fi
    ${ITEM_JOINS}
    `,
    [status, id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

module.exports = { getAll, getOldestUnworked, getById, updateStatus, getGlobalAuditLog, SORT_KEYS };
