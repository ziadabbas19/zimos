'use strict';

// webhookSender.send resolves, never rejects: a header value Node refuses is a
// failed attempt like any other, so it cannot stop a delivery batch.

const { send, statusOf } = require('../../src/modules/webhooks/webhookSender');

describe('webhookSender.send', () => {
  it('a header value HTTP cannot carry is a failed attempt, not a rejection', async () => {
    const result = await send({ url: 'https://hooks.example.com/zimos', body: '{}', headers: { 'X-Api-Key': 'كلمة' }, timeoutMs: 1000 });
    expect(result.status).toBeNull();
    expect(result.error).toMatch(/invalid character/i);
  });

  it('a malformed URL is a failed attempt too', async () => {
    await expect(send({ url: 'not a url', body: '{}', headers: {}, timeoutMs: 1000 })).resolves.toEqual({ status: null, error: 'Invalid URL' });
  });
});

describe('the answer of a Google Apps Script', () => {
  const script = new URL('https://script.google.com/macros/s/AK/exec?token=t');
  const moved = (location) => ({ statusCode: 302, headers: { location } });

  it('a script that ran sends on to its output: delivered', () => {
    expect(statusOf(script, moved('https://script.googleusercontent.com/macros/echo?user_content_key=k'))).toBe(200);
  });

  it('a script not open to anyone sends to the sign-in page: still a failure', () => {
    expect(statusOf(script, moved('https://accounts.google.com/ServiceLogin'))).toBe(302);
    expect(statusOf(script, { statusCode: 302, headers: {} })).toBe(302);
  });

  it('a redirect from any other address is the failure it always was', () => {
    expect(statusOf(new URL('https://shop.example.com/hook'), moved('https://script.googleusercontent.com/x'))).toBe(302);
  });
});
