'use strict';

const checkout = require('../../src/modules/checkout/checkoutValidation');
const orders = require('../../src/modules/orders/orderValidation');
const joiPhone = require('../../src/core/utils/joiPhone');

describe('the phone of an order', () => {
  it('is kept as typed, in 0-9', () => {
    const read = (text) => joiPhone().validate(text);
    expect(read('٠١٠ ١٢٣٤ ٥٦٧٨').value).toBe('010 1234 5678');
    expect(read('+۲۰۱۰۱۲۳۴۵۶۷۸').value).toBe('+201012345678');
    expect(read('01012345678').value).toBe('01012345678');
    expect(read('1'.repeat(33)).error).toBeTruthy();
  });

  it('is read so at the checkout and in an order the team enters', () => {
    const contact = { fullName: 'Nour', phone: '٠١٠١٢٣٤٥٦٧٨', alternatePhone: '٠١١١٢٣٤٥٦٧٨' };
    for (const body of [checkout.checkout.body, orders.create.body]) {
      const { value } = body.extract('contact').validate(contact);
      expect(value).toMatchObject({ phone: '01012345678', alternatePhone: '01112345678' });
    }
  });
});
