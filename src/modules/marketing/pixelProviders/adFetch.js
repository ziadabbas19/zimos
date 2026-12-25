'use strict';

/**
 * One call to an ad platform, with a limit of time: an event is sent from the
 * queue, five pixels at once, and a platform that never answers would hold its
 * place there. Past the limit it counts as unreachable, like a refused
 * connection.
 */
const TIMEOUT_MS = 10000;

async function adFetch(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw err.name === 'TimeoutError' ? new Error('timed out') : err;
  }
}

module.exports = { adFetch };
