'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const db = require('../../db/models');
const env = require('../../config/env');
const { AppError, NotFoundError, ValidationError } = require('../../core/errors/AppError');
const cipher = require('../../core/utils/credentialsCipher');
const logger = require('../../core/utils/logger');
const { recordAudit } = require('../audit/auditService');
const carriers = require('./carriers');
const { isCityDistrict } = require('./carriers/adapterContract');
const { CarrierAuthError } = require('./carriers/carrierErrors');
const { buildIndex, citiesToTree } = require('./carrierAddressMatching');

/**
 * A merchant's connected courier accounts: connect (verify first, store only
 * on success), disconnect, and the decrypted credentials every carrier call
 * needs.
 *
 * Credentials are write-only. They are decrypted here, handed to the adapter
 * and dropped; no response, log line or audit row ever carries them — audits
 * say `credentialsUpdated: true` and nothing more.
 */

// Encryption context: a stored credential only decrypts on the row it was
// written for (see credentialsCipher).
const aadFor = (workspaceId, carrierCode) => `${workspaceId}:${carrierCode}`;

/** Read on every call so tests can swap it. */
const credentialsKey = () => cipher.parseKey(env.carriers.credentialsKey, 'CARRIER_CREDENTIALS_KEY');

function isConfigured() {
  return credentialsKey() !== null;
}

function assertConfigured() {
  if (!isConfigured()) {
    logger.error('Carrier request refused: CARRIER_CREDENTIALS_KEY is not configured');
    throw new AppError(
      'CARRIERS_NOT_CONFIGURED',
      'Courier integrations are not available on this server yet. Please contact support.',
      503
    );
  }
}

/** The adapter as this store sees it; 404 when it doesn't exist for the store. */
async function requireAdapter(workspaceId, code) {
  const adapter = await carriers.adapterFor(code, workspaceId);
  if (!adapter) throw new NotFoundError('Carrier');
  return adapter;
}

function webhookUrlFor(account) {
  return `${env.appUrl.replace(/\/+$/, '')}/api/${env.apiVersion}/webhooks/carriers/${account.carrierCode}/${account.webhookToken}`;
}

/** 32 random bytes, base64url: 43 URL-safe characters. */
function newWebhookToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * What a connect could not prove or read, kept in the settings column under
 * this key (no column of its own): never shown as a setting, never taken
 * from a request. Each connect sets it afresh from the adapter's answer.
 *
 *   customerCredentials: 'unverified'  J&T: no endpoint this API account may
 *       call checks the customer password. Dropped once a booking proves it.
 *   locationList: 'unavailable'        the carrier refuses this account its
 *       address list; bookings take typed names (typedAddressNames). Set or
 *       dropped by a booking that tries the list again.
 */
const VERIFICATION_KEY = '_verification';
const VERIFICATION_MARKS = { customerCredentials: 'unverified', locationList: 'unavailable' };

function verificationOf(account) {
  const value = account && account.settings ? account.settings[VERIFICATION_KEY] : null;
  return value && typeof value === 'object' ? value : null;
}

function merchantSettings(settings) {
  const { [VERIFICATION_KEY]: _omit, ...rest } = settings || {};
  return rest;
}

/** Only the known marks, with their one value; null when none is set. */
function cleanVerification(verification) {
  const marks = {};
  for (const [key, value] of Object.entries(VERIFICATION_MARKS)) {
    if (verification && verification[key] === value) marks[key] = value;
  }
  return Object.keys(marks).length > 0 ? marks : null;
}

function withVerification(settings, verification) {
  const rest = merchantSettings(settings);
  const marks = cleanVerification(verification);
  return marks ? { ...rest, [VERIFICATION_KEY]: marks } : rest;
}

/** The settings to store after a connect whose adapter answered `verification`. */
function settingsWithVerification(settings, verification) {
  return withVerification(settings, verification);
}

/** Sets (value) or drops (null) one mark on a stored account. */
async function setVerificationMark(account, key, value, { transaction } = {}) {
  const current = verificationOf(account) || {};
  if ((current[key] || null) === value) return;
  const next = { ...current };
  if (value == null) delete next[key];
  else next[key] = value;
  await account.update({ settings: withVerification(account.settings, next) }, { transaction });
}

/**
 * After a successful booking: the carrier accepted the stored credentials in
 * full, so an 'unverified' mark no longer holds (a locationList mark stays).
 */
async function markCredentialsProven(account, { transaction } = {}) {
  const verification = verificationOf(account);
  if (!verification || !verification.customerCredentials) return;
  await setVerificationMark(account, 'customerCredentials', null, { transaction });
  logger.info('Carrier customer credentials proven by a booking; unverified mark cleared', {
    workspaceId: account.workspaceId,
    carrierCode: account.carrierCode,
  });
}

/** Whether bookings on this account take typed address names. */
function locationListUnavailable(account) {
  const verification = verificationOf(account);
  return Boolean(verification && verification.locationList === 'unavailable');
}

/** The carrier refused (true) or served (false) its address list to this account. */
async function markLocationList(account, unavailable) {
  if (locationListUnavailable(account) === unavailable) return;
  await setVerificationMark(account, 'locationList', unavailable ? 'unavailable' : null);
  logger.info(unavailable ? 'Carrier address list refused; bookings take typed names' : 'Carrier address list served again; mark cleared', {
    workspaceId: account.workspaceId,
    carrierCode: account.carrierCode,
  });
}

/**
 * `environment` ('production' | 'sandbox') only for a carrier with a sandbox,
 * and only when the credentials could be read. It is derived from the
 * credentials; no credential value is ever part of the result.
 * `verification` only when the connect could not check everything.
 */
function describeConnection(account, adapter, credentials) {
  if (!account) return null;
  const connection = {
    status: account.status,
    settings: merchantSettings(account.settings),
    lastVerifiedAt: account.lastVerifiedAt,
    connectedAt: account.createdAt,
    updatedAt: account.updatedAt,
    webhookUrl: webhookUrlFor(account),
    booking: {
      isDefault: Boolean(account.isDefault),
      autoCreateOn: account.autoCreateOn || 'never',
      allowInspection: Boolean(account.allowInspection),
      courierNotes: account.courierNotes || null,
    },
  };
  if (adapter && typeof adapter.isSandbox === 'function' && credentials) {
    connection.environment = adapter.isSandbox(credentials) ? 'sandbox' : 'production';
  }
  const verification = verificationOf(account);
  if (verification) connection.verification = verification;
  return connection;
}

/**
 * The stored credentials for a listing, or null when they can't be read:
 * a listing never fails over one unreadable row (decryptFor logs it).
 */
function credentialsForListing(adapter, account) {
  if (!account || typeof adapter.isSandbox !== 'function' || !credentialsKey()) return null;
  try {
    return decryptFor(account);
  } catch {
    return null;
  }
}

function describeAdapter(adapter) {
  return {
    code: adapter.code,
    name: adapter.name,
    webhookSetup: adapter.webhookSetup,
    supportsLabel: Boolean(adapter.supportsLabel),
    // Where it delivers (ISO codes); the couriers so far are Egyptian.
    countries: adapter.countries || ['EG'],
    credentialFields: adapter.credentialFields,
    settingFields: adapter.settingFields,
    capabilities: {
      cancel: adapter.capabilities.cancel,
      label: adapter.capabilities.label,
      webhook: adapter.capabilities.webhook,
      polling: adapter.capabilities.polling,
      addressLevels: adapter.capabilities.addressLevels,
      typedAddressNames: Boolean(adapter.capabilities.typedAddressNames),
    },
  };
}

async function listCarriers(workspaceId) {
  const accounts = await db.CarrierAccount.scope('withCredentials').findAll({ where: { workspaceId } });
  const byCode = new Map(accounts.map((a) => [a.carrierCode, a]));
  const { adapters, slug, inBeta } = await carriers.resolveAdaptersFor(workspaceId);
  // Settles "why doesn't this store see carrier X?" from the logs alone.
  logger.info('Carriers listed', { workspaceId, slug, inBeta, carriers: adapters.map((adapter) => adapter.code) });
  return {
    configured: isConfigured(),
    carriers: adapters.map((adapter) => ({
      ...describeAdapter(adapter),
      connection: describeConnection(
        byCode.get(adapter.code),
        adapter,
        credentialsForListing(adapter, byCode.get(adapter.code))
      ),
    })),
  };
}

function validatePart(schema, value, prefix) {
  const { error, value: clean } = schema.validate(value, { abortEarly: false, stripUnknown: true });
  if (error) {
    throw new ValidationError(
      error.details.map((d) => ({ field: [prefix, ...d.path].join('.'), message: d.message })),
      'Invalid body'
    );
  }
  return clean;
}

/**
 * Marks an account invalid when the carrier rejects its credentials — on its
 * own connection, so it sticks even though the caller's transaction is about
 * to roll back with the error.
 */
async function withAuthHandling(account, fn) {
  try {
    return await fn();
  } catch (err) {
    // Rejected credentials or a missing permission: the merchant is told (once a day).
    if (account) require('../notifications/integrationAlerts').carrier(account.workspaceId, account.carrierCode, err);
    if (err instanceof CarrierAuthError && account && account.id) {
      await db.CarrierAccount.update({ status: 'invalid' }, { where: { id: account.id } }).catch((updateErr) =>
        logger.error('Could not mark carrier account invalid', { accountId: account.id, message: updateErr.message })
      );
      logger.warn('Carrier rejected stored credentials; account marked invalid', {
        workspaceId: account.workspaceId,
        carrierCode: account.carrierCode,
      });
    }
    throw err;
  }
}

/**
 * A tierMap keeps only this store's current tiers. Deleting a tier leaves
 * its id behind in the saved map; dropping it here (rather than refusing the
 * whole save) keeps every later settings save working.
 */
async function ownTiersOnly(workspaceId, tierMap) {
  const ids = Object.keys(tierMap);
  if (ids.length === 0) return tierMap;
  const own = new Set(
    (await db.ShippingWeightTier.findAll({ where: { workspaceId, id: ids }, attributes: ['id'] })).map((t) => t.id)
  );
  return Object.fromEntries(Object.entries(tierMap).filter(([id]) => own.has(id)));
}

/**
 * PUT /carriers/:code. Verifies with the carrier before anything is written;
 * a rejected key stores nothing. `credentials` may be omitted to change only
 * the settings of an existing connection (the stored ones are re-verified).
 */
async function connect(workspaceId, code, body, req) {
  const adapter = await requireAdapter(workspaceId, code);
  assertConfigured();

  const existing = await db.CarrierAccount.scope('withCredentials').findOne({ where: { workspaceId, carrierCode: code } });
  if (!body.credentials && !existing) {
    throw new ValidationError([{ field: 'credentials', message: '"credentials" is required' }], 'Invalid body');
  }

  const settings = validatePart(
    adapter.settingsSchema,
    merchantSettings(body.settings || (existing ? existing.settings : {})),
    'settings'
  );
  if (settings.tierMap) settings.tierMap = await ownTiersOnly(workspaceId, settings.tierMap);
  let credentials;
  if (body.credentials) {
    credentials = validatePart(adapter.credentialsSchema, body.credentials, 'credentials');
  } else {
    credentials = decryptFor(existing);
  }
  await carriers.assertSandboxAllowed(adapter, credentials, workspaceId);

  // A rejected key here is the merchant typing it wrong: 422, nothing stored.
  // If it is the STORED key that was rejected, the account is marked invalid.
  const verification = await withAuthHandling(body.credentials ? null : existing, () =>
    adapter.verifyCredentials(credentials, settings)
  );

  const values = {
    credentialsEncrypted: cipher.encrypt(credentials, aadFor(workspaceId, code), credentialsKey()),
    // A check that proved everything clears an earlier 'unverified' mark.
    settings: settingsWithVerification(settings, verification),
    status: 'active',
    lastVerifiedAt: new Date(),
  };

  const account = await db.sequelize
    .transaction(async (transaction) => {
      let row;
      let action;
      let before = null;
      if (existing) {
        before = { status: existing.status, settings: existing.settings };
        await existing.update(values, { transaction });
        row = existing;
        action = 'carrier_account.update';
      } else {
        row = await db.CarrierAccount.create(
          { workspaceId, carrierCode: code, webhookToken: newWebhookToken(), ...values },
          { transaction }
        );
        action = 'carrier_account.connect';
      }
      await recordAudit({
        workspaceId,
        actorUserId: req.user.id,
        action,
        entityType: 'CarrierAccount',
        entityId: row.id,
        before,
        after: { carrierCode: code, status: 'active', settings: values.settings, credentialsUpdated: Boolean(body.credentials) },
        req,
        transaction,
      });
      return row;
    })
    .catch((err) => {
      // Two first-time connects raced: the other one's row won the unique
      // (workspace, carrier) index. Nothing of this request was stored.
      if (err.name === 'SequelizeUniqueConstraintError') {
        throw new AppError(
          'CARRIER_CONNECT_CONFLICT',
          `${adapter.name} was connected by another request at the same time. Reload to see the connection, then save again if needed.`,
          409
        );
      }
      throw err;
    });

  clearCitiesCache(workspaceId, code);
  return {
    carrier: { ...describeAdapter(adapter), connection: describeConnection(account, adapter, credentials) },
    webhook: {
      url: webhookUrlFor(account),
      // Bosta takes the URL on every delivery we create, so there is nothing
      // to paste into its dashboard.
      setup: adapter.webhookSetup,
      manualSetupRequired: adapter.webhookSetup === 'account',
    },
    verification,
  };
}

/**
 * DELETE /carriers/:code. Shipments keep their data; syncing them stops,
 * scheduled polls and manual-cancel checks included (nothing left to read
 * with).
 */
async function disconnect(workspaceId, code, req) {
  await requireAdapter(workspaceId, code);
  return db.sequelize.transaction(async (transaction) => {
    const account = await db.CarrierAccount.findOne({ where: { workspaceId, carrierCode: code }, transaction });
    if (!account) throw new NotFoundError('Carrier connection');
    await db.Shipment.update(
      { nextPollAt: null },
      { where: { workspaceId, carrierCode: code, nextPollAt: { [Op.ne]: null } }, transaction }
    );
    await account.destroy({ transaction });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'carrier_account.disconnect',
      entityType: 'CarrierAccount',
      entityId: account.id,
      before: { carrierCode: code, status: account.status, settings: account.settings },
      req,
      transaction,
    });
    clearCitiesCache(workspaceId, code);
    return { disconnected: true };
  });
}

function decryptFor(account) {
  assertConfigured();
  try {
    return cipher.decrypt(account.credentialsEncrypted, aadFor(account.workspaceId, account.carrierCode), credentialsKey());
  } catch (err) {
    // Wrong/rotated key or a tampered row. The message never includes the value.
    logger.error('Could not decrypt carrier credentials', {
      workspaceId: account.workspaceId,
      carrierCode: account.carrierCode,
      reason: err.message,
    });
    throw new AppError(
      'CARRIER_CREDENTIALS_UNREADABLE',
      'The stored courier credentials could not be read. Reconnect the courier account.',
      409
    );
  }
}

/**
 * The adapter, account and decrypted credentials for a connected carrier.
 * 503 when the server has no key; 409 CARRIER_NOT_CONNECTED otherwise.
 */
async function loadConnection(workspaceId, code, { transaction } = {}) {
  const adapter = await requireAdapter(workspaceId, code);
  assertConfigured();
  const account = await db.CarrierAccount.scope('withCredentials').findOne({
    where: { workspaceId, carrierCode: code },
    transaction,
  });
  if (!account) {
    throw new AppError(
      'CARRIER_NOT_CONNECTED',
      `${adapter.name} is not connected for this store. Connect it under shipping settings, or use carrierCode "manual".`,
      409
    );
  }
  return { adapter, account, credentials: decryptFor(account) };
}

// --- cities (in-memory, per workspace + carrier, ~1h) ----------------------

const CITIES_TTL_MS = 60 * 60 * 1000;
const citiesCache = new Map();

function clearCitiesCache(workspaceId, code) {
  if (workspaceId === undefined) citiesCache.clear();
  else citiesCache.delete(`${workspaceId}:${code}`);
}

/**
 * { cities, tree, index } — the carrier's address list, as a tree, and its
 * normalised match index. `cities` is the carrier's own list: listCities()
 * for a city/district carrier, the tree itself otherwise.
 */
async function loadCities(connection) {
  const key = `${connection.account.workspaceId}:${connection.adapter.code}`;
  const hit = citiesCache.get(key);
  if (hit && Date.now() - hit.at < CITIES_TTL_MS) return hit.value;

  const { adapter, credentials } = connection;
  const legacy = typeof adapter.listCities === 'function' && isCityDistrict(adapter.capabilities.addressLevels);
  const cities = await withAuthHandling(connection.account, () =>
    legacy ? adapter.listCities(credentials) : adapter.listAddressTree(credentials)
  );
  const tree = legacy ? citiesToTree(cities) : cities;
  const value = { cities, tree, index: await buildIndex(tree) };
  citiesCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * GET /carriers/:code/cities. A city/district carrier answers { cities } as
 * it always has; a carrier with other levels answers { levels, cities } with
 * each node's `children`.
 */
async function getCities(workspaceId, code, { cityId } = {}) {
  const connection = await loadConnection(workspaceId, code);
  const { cities } = await loadCities(connection);
  const levels = connection.adapter.capabilities.addressLevels;
  const extra = isCityDistrict(levels) ? {} : { levels };
  if (cityId) {
    const city = cities.find((c) => c.id === cityId);
    if (!city) throw new NotFoundError('City');
    return { ...extra, cities: [city] };
  }
  return { ...extra, cities };
}

module.exports = {
  isConfigured,
  listCarriers,
  connect,
  disconnect,
  loadConnection,
  loadCities,
  getCities,
  withAuthHandling,
  markCredentialsProven,
  locationListUnavailable,
  markLocationList,
  webhookUrlFor,
  clearCitiesCache,
  decryptFor,
  aadFor,
};
