'use strict';

/**
 * One-off, per store: copies product pictures still on another site (a store
 * imported before imports did it) into the store's own media library —
 * catalog/importExport/productImages.js. A picture that cannot be read keeps
 * its address.
 *
 * Dry run by default: it counts and writes nothing. Pass --apply to write.
 *
 *   node scripts/copy-product-images.js --workspace <uuid>
 *   node scripts/copy-product-images.js --workspace <uuid> --apply
 */

const db = require('../src/db/models');
const { copyImages, remoteUrls } = require('../src/modules/catalog/importExport/productImages');

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const id = argv.includes('--workspace') ? argv[argv.indexOf('--workspace') + 1] : null;
  if (!id) throw new Error('--workspace <uuid> is required');
  const workspace = await db.Workspace.findByPk(id);
  if (!workspace) throw new Error(`No store with the id ${id}`);

  const products = await db.Product.findAll({ where: { workspaceId: id }, attributes: ['id', 'media'] });
  const behind = products.filter((product) => remoteUrls(product.media).length > 0);
  console.log(`[copy-product-images] ${apply ? 'APPLY' : 'DRY RUN (pass --apply to write)'}: ${behind.length} of ${products.length} product(s)`);
  for (const product of behind) {
    const result = apply
      ? await copyImages({ workspaceId: id, productId: product.id, userId: workspace.ownerUserId })
      : { copied: 0, left: remoteUrls(product.media).length };
    console.log(`  ${product.id}  copied ${result.copied}, still elsewhere ${result.left}`);
  }
}

main()
  .catch((err) => {
    console.error(`[copy-product-images] ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => db.sequelize.close());
