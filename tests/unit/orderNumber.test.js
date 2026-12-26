'use strict';

const db = require('../../src/db/models');
const { generateOrderNumber } = require('../../src/modules/orders/orderService');

describe('an order number is short enough to read on a call', () => {
  afterEach(() => jest.restoreAllMocks());

  it('is ORD- and six digits, asked about in the store and transaction it is for', async () => {
    const count = jest.spyOn(db.Order, 'count').mockResolvedValue(0);
    const transaction = {};
    const number = await generateOrderNumber('ws-1', transaction);
    expect(number).toMatch(/^ORD-[1-9]\d{5}$/);
    expect(count).toHaveBeenCalledWith({ where: { workspaceId: 'ws-1', orderNumber: number }, transaction });
  });

  it('tries again when the store already has the number', async () => {
    const count = jest.spyOn(db.Order, 'count').mockResolvedValueOnce(1).mockResolvedValue(0);
    expect(await generateOrderNumber('ws-1', {})).toMatch(/^ORD-\d{6}$/);
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('grows to eight digits once the six are nearly used up', async () => {
    const count = jest.spyOn(db.Order, 'count');
    for (let i = 0; i < 4; i += 1) count.mockResolvedValueOnce(1);
    count.mockResolvedValue(0);
    expect(await generateOrderNumber('ws-1', {})).toMatch(/^ORD-\d{8}$/);
  });
});
