'use strict';

const { createIndexConcurrently, dropIndexConcurrently } = require('../concurrentIndex');

/**
 * whatsapp_conversations_open_idx (workspace_id) WHERE status = 'open'
 *   The inbox's badges (open, mine, unread) and the menu's unread count, on
 *   every dashboard open: they count open conversations only, and an old
 *   store's are nearly all closed.
 *
 * Built CONCURRENTLY (messages keep arriving), without a transaction; run-twice
 * safe. Down drops it.
 */
const INDEX = 'whatsapp_conversations_open_idx';

module.exports = {
  up: async (queryInterface) => {
    await createIndexConcurrently(queryInterface, {
      name: INDEX,
      table: 'whatsapp_conversations',
      definition: "(workspace_id) WHERE status = 'open'",
    });
  },

  down: async (queryInterface) => {
    await dropIndexConcurrently(queryInterface, INDEX);
  },
};
