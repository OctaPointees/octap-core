import { describe, expect, it } from 'vitest';
import { renderSignInError, renderSignInPage, SIGN_IN_MESSAGE } from '#api/rest/customer-sign-in.page.js';

const view = {
  requestId: 'request-1',
  organizationName: 'Shop <b>',
  organizationLogoUrl: null,
  googleClientId: 'customer-client',
  nonce: 'nonce-1',
  origin: 'https://shop.example',
};

describe('customer sign-in page', () => {
  it('loads Google for the request and replies only to the allowed origin', () => {
    const html = renderSignInPage(view);
    expect(html).toContain('accounts.google.com/gsi/client');
    expect(html).toContain('Sign in to Shop &#60;b&#62;');
    expect(html).toContain('<strong>shop.example</strong>');
    expect(html).not.toContain('<img');
    const config = JSON.parse(
      /<script id="config" type="application\/json">(.*?)<\/script>/s.exec(html)![1],
    ) as unknown;
    expect(config).toEqual({
      requestId: 'request-1',
      googleClientId: 'customer-client',
      nonce: 'nonce-1',
      origin: 'https://shop.example',
      type: SIGN_IN_MESSAGE,
    });
  });

  it('keeps the phone step that follows Google (OCT-280, OCT-424)', () => {
    const html = renderSignInPage(view);
    for (const id of ['phone', 'share', 'code']) expect(html).toContain(`<form id="${id}"`);
    // A new customer confirms the name Google gave, above the number.
    expect(html.indexOf('id="display-name"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="display-name"')).toBeLessThan(html.indexOf('id="phone-number"'));
    expect(html).toContain('I agree to share the above information with Shop &#60;b&#62;.');
    for (const path of [
      '/v1/identity/sign-in/phone',
      '/v1/identity/sign-in/phone/verify',
      '/v1/identity/sign-in/phone/share',
    ])
      expect(html).toContain(`'${path}'`);
  });

  it("shows the organization's logo when it has one", () => {
    const html = renderSignInPage({ ...view, organizationLogoUrl: 'https://cdn.example/logo.png?a=1&b="2"' });
    expect(html).toContain('<img src="https://cdn.example/logo.png?a=1&#38;b=&#34;2&#34;"');
  });

  it('explains a refused request without loading Google or posting anything back', () => {
    const html = renderSignInError('Origin <x> is not allowed');
    expect(html).toContain('Origin &#60;x&#62; is not allowed');
    expect(html).not.toContain('accounts.google.com');
    expect(html).not.toContain('postMessage');
  });
});
