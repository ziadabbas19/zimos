'use strict';

const db = require('../../../db/models');
const { NotFoundError, ValidationError } = require('../../../core/errors/AppError');
const { context } = require('../reportsService');

/**
 * The store's timeline under the charts: the notes its people wrote, and what
 * the store itself did on a day (a product added, the site published), read
 * from the audit log. Those are counts by kind and day, never who did it or to
 * what: the log itself asks for a permission of its own.
 */
const CATEGORIES = Object.freeze(['marketing', 'discounts', 'products', 'website', 'fulfillment', 'operations', 'other']);
const MAX_PER_STORE = 500;

/** The audit actions worth a mark on a chart, by the word the dashboard has for them. */
const EVENT_KINDS = Object.freeze({
  'product.create': 'product_added',
  'product.import': 'product_added',
  'product.delete': 'product_removed',
  'website.publish': 'site_published',
  'theme.activate': 'theme_changed',
  'discount.create': 'discount_added',
  'discount.bulk_create': 'discount_added',
  'offer.create': 'offer_added',
});

const present = (row) => ({
  id: row.id,
  title: row.title,
  description: row.description,
  category: row.category,
  startsOn: row.startsOn,
  endsOn: row.endsOn,
});

/** What touches the range: a note that began before it and has not ended by its first day is there too. */
async function listAnnotations(workspaceId, query) {
  const { window, tz } = await context(workspaceId, query);
  const run = (sql, extra) =>
    db.sequelize.query(sql, {
      replacements: { workspaceId, tz, start: window.start, end: window.end, ...extra },
      type: db.Sequelize.QueryTypes.SELECT,
    });
  const [notes, events] = await Promise.all([
    run(
      `SELECT id, title, description, category, starts_on::text AS "startsOn", ends_on::text AS "endsOn"
         FROM analytics_annotations
        WHERE workspace_id = :workspaceId
          AND starts_on <= ((CAST(:end AS timestamptz) - interval '1 millisecond') AT TIME ZONE :tz)::date
          AND coalesce(ends_on, starts_on) >= (CAST(:start AS timestamptz) AT TIME ZONE :tz)::date
        ORDER BY starts_on, created_at`
    ),
    run(
      `SELECT ((created_at AT TIME ZONE :tz)::date)::text AS day, action, count(*)::int AS count
         FROM audit_logs
        WHERE workspace_id = :workspaceId AND created_at >= :start AND created_at < :end AND action IN (:actions)
        GROUP BY 1, 2 ORDER BY 1`,
      { actions: Object.keys(EVENT_KINDS) }
    ),
  ]);
  // Two actions may be one kind.
  const byKind = new Map();
  for (const { day, action, count } of events) {
    const kind = EVENT_KINDS[action];
    const key = `${day} ${kind}`;
    byKind.set(key, { day, kind, count: count + (byKind.has(key) ? byKind.get(key).count : 0) });
  }
  return { categories: CATEGORIES, annotations: notes.map(present), events: [...byKind.values()] };
}

function assertDates({ startsOn, endsOn }) {
  if (endsOn && endsOn < startsOn) throw new ValidationError([{ field: 'endsOn', message: 'The last day must not be before the first' }]);
}

async function createAnnotation(workspaceId, userId, body) {
  assertDates(body);
  if ((await db.AnalyticsAnnotation.count({ where: { workspaceId } })) >= MAX_PER_STORE) {
    throw new ValidationError([{ field: 'title', message: `A store may keep ${MAX_PER_STORE} notes` }]);
  }
  return present(await db.AnalyticsAnnotation.create({ ...body, workspaceId, createdByUserId: userId }));
}

async function find(workspaceId, id) {
  const row = await db.AnalyticsAnnotation.findOne({ where: { id, workspaceId } });
  if (!row) throw new NotFoundError('Annotation');
  return row;
}

async function updateAnnotation(workspaceId, id, body) {
  const row = await find(workspaceId, id);
  const before = present(row);
  assertDates(body);
  await row.update(body);
  return { before, after: present(row) };
}

async function deleteAnnotation(workspaceId, id) {
  const row = await find(workspaceId, id);
  await row.destroy();
  return present(row);
}

module.exports = { CATEGORIES, listAnnotations, createAnnotation, updateAnnotation, deleteAnnotation };
