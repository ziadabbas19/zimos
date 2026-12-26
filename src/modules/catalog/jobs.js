'use strict';

module.exports = {
  processors: [
    {
      // One product import: creates the products and writes the error report
      // (importExport/productTransfer.js). The `io` queue tries a job once;
      // the import row records what happened either way.
      queue: 'io',
      name: 'catalog.import',
      // eslint-disable-next-line global-require
      handle: (job) => require('./importExport/productTransfer').runImport(job.payload.importId),
      // Its worker stopped mid-run: close the import as failed instead of
      // leaving it "running" for good.
      // eslint-disable-next-line global-require
      onInterrupted: (job) => require('./importExport/productTransfer').importInterrupted(job),
    },
    {
      // One imported product's pictures, copied from the old site into the store's library.
      queue: 'io',
      name: 'catalog.copy_images',
      resumable: true,
      // eslint-disable-next-line global-require
      handle: (job) => require('./importExport/productImages').copyImages(job.payload),
    },
  ],
};
