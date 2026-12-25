'use strict';

// The invoice's header: the business as the store wrote it, and the day it
// was issued on the store's clock.

jest.mock('../../src/core/pdf/bidiText', () => ({ registerFonts: () => {}, hasArabic: () => false, drawText: jest.fn(() => 60) }));

const { drawText } = require('../../src/core/pdf/bidiText');
const { drawInvoice } = require('../../src/modules/orders/orderInvoicePdf');

/** A document that keeps the text drawn on it. */
function paper() {
  const lines = [];
  const doc = new Proxy({ page: { width: 595, height: 842, margins: { left: 40 } }, y: 0 }, {
    get: (target, key) => (key in target ? target[key] : (...args) => {
      if (key === 'text') lines.push(args[0]);
      return key === 'heightOfString' || key === 'widthOfString' ? 10 : doc;
    }),
  });
  return { doc, lines };
}

const order = { orderNumber: 'ORD-1', currency: 'EGP', items: [], subtotalAmount: 0, discountAmount: 0, shippingAmount: 0, taxAmount: 0, totalAmount: 0, amountPaid: 0, amountRefunded: 0 };
const invoice = { invoiceNumber: 'INV-1', issuedAt: '2026-03-10T22:30:00.000Z', totalAmount: 0, lineItems: [] };

function print(workspace) {
  drawText.mockClear();
  const { doc, lines } = paper();
  drawInvoice(doc, { order, invoice, workspace });
  return { lines, drawn: drawText.mock.calls.map((call) => call[1]) };
}

describe('the invoice', () => {
  it('is dated by the store\'s clock', () => {
    expect(print({ name: 'Nile', timezone: 'Africa/Cairo', settings: {} }).lines).toContain('Date: 2026-03-11');
    expect(print({ name: 'Nile', timezone: 'America/New_York', settings: {} }).lines).toContain('Date: 2026-03-10');
  });

  it('carries the legal name as well as the company', () => {
    const { drawn } = print({ name: 'Nile', timezone: 'Africa/Cairo', settings: { account: { legal: { name: 'Mona Ali', company: 'Nile LLC' } } } });
    expect(drawn).toEqual(expect.arrayContaining(['Nile LLC', 'Mona Ali']));
  });
});
