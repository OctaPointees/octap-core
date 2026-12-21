import { describe, expect, it } from 'vitest';
import { apiKeyBlockEmail } from '#domain/developer/api-key-blocks.service.js';

const key = { name: 'POS', keyPrefix: 'octap_live_ab12cd34' };

describe('apiKeyBlockEmail', () => {
  it('tells the Owners a leaked key was blocked and what to do, in English then Vietnamese', () => {
    const email = apiKeyBlockEmail({ organizationName: 'Alpha Cafe', key, kind: 'SHOWN', contactEmail: null });
    expect(email.subject).toBe('Alpha Cafe: OctaP blocked an API key');
    expect(email.text).toContain('it may have leaked');
    expect(email.text).toContain('Create a new key');
    expect(email.text).toContain('vì key có thể đã bị lộ');
    expect(email.text.indexOf('may have leaked')).toBeLessThan(email.text.indexOf('bị lộ'));
  });

  it('says only that a key was blocked when the reason is internal, with OctaP to contact', () => {
    const email = apiKeyBlockEmail({
      organizationName: 'Alpha Cafe',
      key,
      kind: 'INTERNAL',
      contactEmail: 'support@octap.biz',
    });
    expect(email.text).not.toMatch(/leak|bị lộ|traffic|abuse/i);
    expect(email.text).toContain('Một API key của bạn đã bị OctaP khoá');
    expect(email.text).toContain('support@octap.biz');
  });

  it('says the key works again once unblocked', () => {
    const email = apiKeyBlockEmail({ organizationName: 'Alpha Cafe', key, kind: 'UNBLOCKED', contactEmail: null });
    expect(email.subject).toBe('Alpha Cafe: OctaP unblocked an API key');
    expect(email.text).toContain('It works again.');
    expect(email.text).toContain('"POS" (octap_live_ab12cd34…)');
  });
});
