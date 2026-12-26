'use strict';

const http = require('http');
const https = require('https');
const env = require('../../config/env');
const { checkUrl, guardedLookup, literalAddressError } = require('../webhooks/webhookUrlGuard');

/**
 * Reads a picture from another site, so a store moved here stops depending on
 * the old one. A request our server makes to an address a merchant gave:
 * public addresses only, every redirect checked like the first address, a hard
 * deadline and a size cap. The bytes decide what it is (mediaService), not
 * the headers.
 */

const TIMEOUT_MS = 20 * 1000;
const MAX_REDIRECTS = 3;

/** Whether a picture's address is somewhere else: not our storage, not a template's own art (/xs/NN/…). */
function isRemoteImage(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    return false;
  }
  if (/^\/xs\/\d\d\//.test(url.pathname)) return false;
  return ![env.appUrl, env.storage.r2.publicUrl].some((ours) => ours && value.startsWith(`${ours.replace(/\/$/, '')}/`));
}

async function fetchOnce(address, maxBytes) {
  checkUrl(address, 'url', { allowHttp: true, label: 'image URL' });
  const url = new URL(address);
  const refused = literalAddressError(url.hostname);
  if (refused) throw refused;
  return new Promise((resolve, reject) => {
    let timer = null;
    const settle = (finish, value) => {
      clearTimeout(timer);
      finish(value);
    };
    const req = (url.protocol === 'https:' ? https : http).get(
      url,
      { lookup: guardedLookup, headers: { accept: 'image/*', 'user-agent': 'ZimosImporter/1.0' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return settle(resolve, { redirect: res.headers.location });
        }
        if (res.statusCode !== 200) return req.destroy(new Error(`answered ${res.statusCode}`));
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) req.destroy(new Error('too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => settle(resolve, { buffer: Buffer.concat(chunks) }));
        res.on('error', (err) => settle(reject, err));
        return undefined;
      }
    );
    timer = setTimeout(() => req.destroy(new Error('timed out')), TIMEOUT_MS);
    req.on('error', (err) => settle(reject, err));
  });
}

async function fetchRemoteImage(address, maxBytes) {
  let next = address;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { buffer, redirect } = await fetchOnce(next, maxBytes);
    if (buffer) return buffer;
    // Here and not in the answer's own callback, where an address that cannot be read would end the process.
    next = new URL(redirect, next).toString();
  }
  throw new Error('too many redirects');
}

module.exports = { isRemoteImage, fetchRemoteImage };
