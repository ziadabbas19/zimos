'use strict';

module.exports = {
  processors: [
    {
      // Small copies for the pictures uploaded before the library had them.
      queue: 'io',
      name: 'media.thumbnails',
      resumable: true,
      // eslint-disable-next-line global-require
      handle: (job) => require('./mediaThumbnails').makeMissing(job.payload.workspaceId),
    },
  ],
};
