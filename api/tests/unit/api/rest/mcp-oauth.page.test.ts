import { describe, expect, it } from 'vitest';
import { renderAuthorizationError, renderAuthorizationPage } from '#api/rest/mcp-oauth.page.js';

const view = {
  requestId: 'request-1',
  clientName: 'Claude <b>',
  redirectHost: 'claude.ai',
  googleClientId: 'console-client',
  canWrite: true,
};

describe('MCP connect page', () => {
  it('names the app, escaped, and carries the request and the Google client for the script', () => {
    const html = renderAuthorizationPage(view);
    expect(html).toContain('<h1>Connect Claude &#60;b&#62; to OctaP</h1>');
    expect(html).not.toContain('Claude <b>');
    const config = JSON.parse(/<script id="config" type="application\/json">(.*?)<\/script>/.exec(html)![1]);
    expect(config).toEqual({ requestId: 'request-1', googleClientId: 'console-client' });
    expect(html).toContain('https://accounts.google.com/gsi/client');
    expect(html).toContain('<span class="host">claude.ai</span>');
  });

  it('asks about changes on the organization step only, and only when the app asked for them', () => {
    const html = renderAuthorizationPage(view);
    // On the page from the start, hidden until Google is done, then shown with the organizations.
    expect(html).toContain('<label class="choice" id="write-choice" hidden><input type="checkbox" id="allow-write">');
    expect(html).toContain("document.getElementById('write-choice')?.removeAttribute('hidden');");
    // Sent with the organization chosen, never with Google.
    expect(html).toContain('organizationId: organization.organizationId, allowWrite }');
    expect(html).toContain("post('/oauth/authorize/google', { requestId: config.requestId, credential })");
    expect(html).toContain('whether it may also make changes');

    const readOnly = renderAuthorizationPage({ ...view, canWrite: false });
    expect(readOnly).not.toContain('id="allow-write"');
    expect(readOnly).toContain('It cannot change anything.');
  });

  it("stays light on a white ground in OctaP's style, also on a device in dark mode", () => {
    for (const html of [renderAuthorizationPage(view), renderAuthorizationError('x')]) {
      expect(html).toContain('color-scheme: light;');
      expect(html).toContain('--ground: #ffffff');
      expect(html).not.toContain('prefers-color-scheme');
      expect(html).toContain('family=Manrope');
      expect(html).toContain('class="mark"');
    }
  });

  it('shows a refused request as a page, escaped, without Google', () => {
    const html = renderAuthorizationError('redirect_uri <script> is not registered');
    expect(html).toContain('<h1>Cannot sign in</h1>');
    expect(html).toContain('redirect_uri &#60;script&#62; is not registered');
    expect(html).not.toContain('accounts.google.com');
  });
});
