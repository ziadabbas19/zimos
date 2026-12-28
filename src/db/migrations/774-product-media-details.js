'use strict';

/**
 * products.media: an assistant that put a product's pictures in a new order
 * (modules/mcp, since migration 768) saved their addresses alone, so a video
 * lost its kind and its cover and its page no longer played it.
 *
 * Each such entry gets back what the audit log last knew of the same address
 * on the same product. The order, and an entry that says more than its
 * address, stay as they are. Run-twice safe; down has nothing to undo.
 */
const SINCE = '2026-12-23';
const BARE = "(m ? 'url') AND (m - 'url') = '{}'::jsonb";

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      WITH bare AS (
        SELECT DISTINCT p.id
          FROM audit_logs a
          JOIN products p ON p.id::text = a.entity_id
         CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(p.media) WHEN 'array' THEN p.media ELSE '[]'::jsonb END) AS e(m)
         WHERE a.created_at >= '${SINCE}' AND a.action = 'product.update' AND a.entity_type = 'Product' AND ${BARE}
      ), known AS (
        SELECT DISTINCT ON (b.id, m->>'url') b.id, m->>'url' AS url, m AS entry
          FROM bare b
          JOIN audit_logs a ON a.entity_type = 'Product' AND a.entity_id = b.id::text AND a.action = 'product.update' AND a.created_at >= '${SINCE}'
         CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(a.before_state->'media') WHEN 'array' THEN a.before_state->'media' ELSE '[]'::jsonb END) AS e(m)
         WHERE (m ? 'url') AND NOT (${BARE})
         ORDER BY b.id, m->>'url', a.created_at DESC
      ), filled AS (
        SELECT p.id, jsonb_agg(CASE WHEN ${BARE} THEN COALESCE(k.entry, m) ELSE m END ORDER BY e.at) AS media, count(k.entry) FILTER (WHERE ${BARE}) AS found
          FROM bare b
          JOIN products p ON p.id = b.id
         CROSS JOIN LATERAL jsonb_array_elements(p.media) WITH ORDINALITY AS e(m, at)
          LEFT JOIN known k ON k.id = p.id AND k.url = m->>'url'
         GROUP BY p.id
      )
      UPDATE products p SET media = f.media FROM filled f WHERE f.id = p.id AND f.found > 0`);
  },
  down: async () => {},
};
