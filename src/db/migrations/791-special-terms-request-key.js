'use strict';

const { guarded } = require('../migrationGuards');

/**
 * subscription_terms.idempotency_key   VARCHAR(200) NULL
 *   the Idempotency-Key a grant was sent with (billing/specialTermsService):
 *   the same one again gives that grant back, not a second one.
 *
 * Unique per workspace; the earlier grants have none. Run-twice safe. down
 * drops both.
 */
const INDEX = 'subscription_terms_workspace_key_unique';

module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('subscription_terms', 'idempotency_key', {
      type: Sequelize.DataTypes.STRING(200),
      allowNull: true,
    });
    await queryInterface.sequelize.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ${INDEX} ON subscription_terms (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL`
    );
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ${INDEX}`);
    await guarded(queryInterface).removeColumn('subscription_terms', 'idempotency_key');
  },
};
