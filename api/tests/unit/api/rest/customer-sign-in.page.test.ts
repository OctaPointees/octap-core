import { describe, expect, it } from 'vitest';
import { renderSignInError, renderSignInPage, SIGN_IN_MESSAGE } from '#api/rest/customer-sign-in.page.js';

const view = {
  requestId: 'request-1',
  organizationName: 'Shop <b>',
  organizationLogoUrl: null,
  googleClientId: 'customer-client',
  nonce: 'nonce-1',
  origin: 'https://shop.example',
  profileFields: [] as Array<'DATE_OF_BIRTH' | 'GENDER' | 'ADDRESS'>,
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

  it('keeps the phone step that follows Google, and no share step (OCT-280, OCT-424)', () => {
    const html = renderSignInPage(view);
    for (const id of ['phone', 'code']) expect(html).toContain(`<form id="${id}"`);
    expect(html).not.toContain('<form id="share"');
    // A new customer confirms the name Google gave, above the number.
    expect(html.indexOf('id="display-name"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="display-name"')).toBeLessThan(html.indexOf('id="phone-number"'));
    expect(html).toContain('I agree to share the above information with Shop &#60;b&#62;.');
    for (const path of ['/v1/identity/sign-in/phone', '/v1/identity/sign-in/phone/verify'])
      expect(html).toContain(`'${path}'`);
    expect(html).not.toContain('/v1/identity/sign-in/phone/share');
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

  it('asks a new customer only for the details the business turned on, each marked optional, in a set order', () => {
    const plain = renderSignInPage(view);
    expect(plain).not.toMatch(/id="(date-of-birth|gender|address)"/);
    expect(plain).not.toContain('a few details');

    const html = renderSignInPage({ ...view, profileFields: ['ADDRESS', 'DATE_OF_BIRTH'] });
    expect(html).toContain('<input id="date-of-birth" type="date" autocomplete="bday" min="1900-01-01">');
    expect(html).toContain('<input id="address" type="text" autocomplete="street-address" maxlength="200">');
    expect(html).not.toContain('id="gender"');
    expect(html.indexOf('id="date-of-birth"')).toBeLessThan(html.indexOf('id="address"'));
    expect(html.indexOf('id="address"')).toBeLessThan(html.indexOf('id="consent"'));
    expect(html.match(/\(optional\)/g)).toHaveLength(2);
    expect(html).toContain('a few details if you like');
    // Sent with the number; an empty one is left out.
    expect(html).toContain("dateOfBirth: optional('date-of-birth')");
  });

  it('offers the genders with "prefer not to say" first, which sends nothing', () => {
    const html = renderSignInPage({ ...view, profileFields: ['GENDER'] });
    expect(html).toContain(
      '<select id="gender"><option value="">Prefer not to say</option><option value="MALE">Male</option><option value="FEMALE">Female</option><option value="OTHER">Other</option></select>',
    );
  });

  it('offers occupation, income bands in VND and marital statuses, each optional, after the earlier details', () => {
    const html = renderSignInPage({
      ...view,
      profileFields: ['MARITAL_STATUS', 'OCCUPATION', 'MONTHLY_INCOME', 'GENDER'],
    });
    expect(html).toContain('<input id="occupation" type="text" autocomplete="organization-title" maxlength="100">');
    expect(html).toContain(
      '<select id="monthly-income"><option value="">Prefer not to say</option><option value="UNDER_5M">',
    );
    expect(html).toContain('<option value="OVER_50M">Over 50 million ₫</option>');
    expect(html).toContain(
      '<select id="marital-status"><option value="">Prefer not to say</option><option value="SINGLE">',
    );
    const at = (id: string) => html.indexOf(`id="${id}"`);
    expect(at('gender')).toBeLessThan(at('occupation'));
    expect(at('occupation')).toBeLessThan(at('monthly-income'));
    expect(at('monthly-income')).toBeLessThan(at('marital-status'));
    expect(html.match(/\(optional\)/g)).toHaveLength(4);
    for (const sent of [
      "occupation: optional('occupation')",
      "monthlyIncome: optional('monthly-income')",
      "maritalStatus: optional('marital-status')",
    ])
      expect(html).toContain(sent);
  });

  it('asks about offers on each channel the business chose, unticked and apart from the required agreement', () => {
    const plain = renderSignInPage(view);
    expect(plain).not.toContain('Offers from');
    const html = renderSignInPage({ ...view, profileFields: ['MARKETING_SMS', 'MARKETING_EMAIL'] });
    expect(html).toContain('<legend>Offers from Shop &#60;b&#62; <span class="optional">(optional)</span></legend>');
    expect(html).toContain('<input id="marketing-email" type="checkbox"><span>Send me offers by email</span>');
    expect(html).toContain('<input id="marketing-sms" type="checkbox"><span>Send me offers by SMS</span>');
    expect(html).not.toContain('id="marketing-zalo"');
    expect(html).not.toMatch(/id="marketing-[a-z]+" type="checkbox" (checked|required)/);
    expect(html.indexOf('id="consent"')).toBeLessThan(html.indexOf('id="marketing-email"'));
    expect(html.indexOf('id="marketing-email"')).toBeLessThan(html.indexOf('id="marketing-sms"'));
    expect(html).not.toContain('a few details');
    expect(html).toContain("marketingEmail: $('marketing-email') ? $('marketing-email').checked : undefined");
  });

  it('stays light on a white ground, also on a device in dark mode', () => {
    const html = renderSignInPage(view);
    expect(html).toContain('color-scheme: light;');
    expect(html).toContain('--ground: #ffffff');
    expect(html).not.toContain('prefers-color-scheme');
  });
});
