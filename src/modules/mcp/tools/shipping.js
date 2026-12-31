'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { GOVERNORATES } = require('../../shipping/governorates');
const { updateSettings } = require('../../shipping/shippingValidation');
const { major, minor, price, checked } = require('./shared');

/** Shipping prices for the assistant. Zones, weights and couriers are changed in the dashboard only. */

async function getShipping({ workspaceId }) {
  const { settings, governorates, carriers } = await require('../../shipping/shippingSettingsService').getSettings(workspaceId);
  const zones = await require('../../shipping/shippingService').listZones(workspaceId);
  const nameOf = new Map(governorates.map((g) => [g.code, `${g.ar} (${g.en})`]));
  return {
    pricingMode: settings.pricingMode,
    defaultPrice: major(settings.defaultRateAmount),
    freeShippingFrom: major(settings.freeShippingThresholdAmount),
    governoratePrices: Object.entries(settings.governorateRates).map(([code, amount]) => ({ code, governorate: nameOf.get(code) || code, price: major(amount) })),
    // Empty: the store delivers everywhere.
    deliversOnlyTo: settings.servedGovernorates.map((code) => nameOf.get(code) || code),
    zones: zones.map((z) => ({ name: z.name, active: z.isActive, regions: z.regions, rates: (z.rates || []).filter((r) => r.isActive).map((r) => r.name) })),
    defaultCourier: settings.defaultCarrierCode,
    couriers: carriers,
  };
}

async function setShippingPrices({ workspaceId, args, req }) {
  const settings = require('../../shipping/shippingSettingsService');
  const { governoratePrices = [], defaultPrice, freeShippingFrom } = args;
  const body = {};
  if (governoratePrices.length > 0) {
    // The service replaces the whole map, so the other governorates are sent with it.
    const rates = { ...(await settings.getSettings(workspaceId)).settings.governorateRates };
    for (const { code, price: amount } of governoratePrices) {
      if (amount === null) delete rates[code];
      else rates[code] = minor(amount);
    }
    body.governorateRates = rates;
  }
  if (defaultPrice !== undefined) body.defaultRateAmount = minor(defaultPrice);
  if (freeShippingFrom !== undefined) body.freeShippingThresholdAmount = minor(freeShippingFrom);
  await settings.updateSettings(workspaceId, checked(updateSettings.body, body), req);
  return getShipping({ workspaceId });
}

module.exports = [
  {
    name: 'get_shipping',
    title: 'Read the shipping prices',
    description: 'The store\'s shipping: its price for each governorate, free shipping, where it delivers, and which couriers are connected.',
    scope: 'shipping_areas:read',
    permission: PERMISSIONS.SHIPPING_MANAGE,
    readOnly: true,
    input: Joi.object({}),
    run: getShipping,
  },
  {
    name: 'set_shipping_prices',
    title: 'Change the shipping prices',
    description: 'Changes the price for a governorate, the default price, or the order total that ships free. Only what you send changes. Shoppers pay the new price right away: tell the merchant the old and new prices and wait for a yes.',
    scope: 'shipping_areas:write',
    permission: PERMISSIONS.SHIPPING_MANAGE,
    input: Joi.object({
      governoratePrices: Joi.array()
        .items(
          Joi.object({
            code: Joi.string()
              .valid(...GOVERNORATES.map((g) => g.code))
              .required(),
            price: price().allow(null).required().description('null goes back to the default price'),
          })
        )
        .min(1)
        .max(GOVERNORATES.length)
        .unique('code'),
      defaultPrice: price().allow(null).description('For every governorate without a price of its own'),
      freeShippingFrom: price().allow(null).description('An order of this much or more ships free. null stops it'),
    }).min(1),
    run: setShippingPrices,
  },
];
