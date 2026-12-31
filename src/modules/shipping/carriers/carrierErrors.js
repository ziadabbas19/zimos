'use strict';

const { AppError } = require('../../../core/errors/AppError');

/**
 * Errors adapters throw. All are AppErrors, so anything that escapes reaches
 * the client with a stable code; the service layer additionally reacts to
 * CarrierAuthError by marking the account 'invalid'.
 */

/**
 * The carrier rejected the credentials themselves (e.g. revoked API key).
 * `what` names them for the merchant ("the username or password").
 */
class CarrierAuthError extends AppError {
  constructor(carrierName, what = 'the API key') {
    super(
      'CARRIER_AUTH_FAILED',
      `${carrierName} rejected ${what}. Check it in ${carrierName}'s dashboard and connect the account again.`,
      422
    );
    this.name = 'CarrierAuthError';
  }
}

/**
 * Valid credentials whose scope doesn't allow this action. `details.endpoint`
 * when the carrier refuses the endpoint itself to this account (J&T): the
 * cancel flow then answers with this error rather than CARRIER_CANCEL_FAILED.
 */
class CarrierPermissionError extends AppError {
  constructor(message, details) {
    super('CARRIER_PERMISSION_DENIED', message, 422, details);
    this.name = 'CarrierPermissionError';
  }
}

/**
 * Anything else the carrier refused or failed at. 424 Failed Dependency, not
 * 502: an edge proxy may swap a 502 for its own page, without our CORS
 * headers, and the dashboard then sees a network failure instead of this
 * message. The error handler still logs it at error level.
 */
class CarrierError extends AppError {
  constructor(message, details) {
    super('CARRIER_ERROR', message, 424, details);
    this.name = 'CarrierError';
  }
}

/**
 * A booking whose answer does not say whether the carrier took it: a 5xx, or a
 * body that cannot be read. As with no answer at all, the parcel may exist, and
 * booking again could make a second one, so the merchant is told where to look.
 */
const bookingUnclear = (res) => res.status >= 500 || !res.json;
const checkBeforeRebooking = (carrierName, what) =>
  `The ${what} may still have been created — check your ${carrierName} dashboard before booking this order again.`;

/**
 * A carrier's error text, safe to show a merchant: any credential value that
 * might have been echoed back is cut out, control characters are dropped, and
 * the length is capped.
 */
function sanitizeCarrierMessage(message, secrets = []) {
  let text = typeof message === 'string' ? message : '';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[redacted]');
  }
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

module.exports = {
  CarrierAuthError,
  CarrierPermissionError,
  CarrierError,
  bookingUnclear,
  checkBeforeRebooking,
  sanitizeCarrierMessage,
};
