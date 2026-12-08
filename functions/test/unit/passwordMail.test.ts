import { describe, it, expect } from 'vitest';
import { APP_NAME, APP_STORE_URL, APPS_HELP_ADDRESS, PLAY_STORE_URL, WEB_APP_URL } from '@sabeel/shared';
import { composeMessage, plainMessage } from '../../src/mail';
import { isLinkable, linkKind, passwordMail, validateLinkEmail } from '../../src/passwordLinks';
import { parseMessage } from '../mailMessage';

/**
 * What a student is promised by a password email: it comes from the
 * institute, says which app and whether they are setting a password or
 * replacing one, carries the one link that does it, in the text and in the
 * HTML alike, and nothing of Firebase's. Who is sent one is held by
 * passwordLinks.integration.test.ts.
 */

const LINK = 'https://oursabeel-lms.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=abc&apiKey=k&continueUrl=https%3A%2F%2Foursabeel-lms.web.app%2F&lang=en';
const TO = { name: 'Fatima Ahmed', email: 'fatima@example.com' };

describe('passwordMail', () => {
  it('names the institute and the app, and says whether it sets or resets', () => {
    expect(passwordMail('set', TO, LINK).subject).toBe('Set up your Sabeel Institute LMS account');
    expect(passwordMail('reset', TO, LINK).subject).toBe('Reset your Sabeel Institute LMS password');
    expect(APP_NAME).toBe('Sabeel Institute LMS');
  });

  it('goes to the student, by name, with no Reply-To', () => {
    const m = passwordMail('set', TO, LINK);
    expect(m.to).toEqual({ name: 'Fatima Ahmed', address: 'fatima@example.com' });
    expect(m.replyTo).toBeUndefined();
    expect(m.text.startsWith('Assalamu Alaikum Fatima Ahmed,\n')).toBe(true);
  });

  it('carries the link in both parts: bare in the text, an anchor in the HTML', () => {
    for (const kind of ['set', 'reset'] as const) {
      const m = passwordMail(kind, TO, LINK);
      expect(m.text.split('\n')).toContain(LINK);
      expect(m.html).toContain(`<a href="${LINK.replace(/&/g, '&amp;')}">`);
      expect(m.html!.match(/<a href="[^"]*(?:__\/auth|oobCode)[^"]*"/g)).toHaveLength(1);
    }
  });

  it('says where to sign in: the website and both stores, in both parts, in both emails', () => {
    for (const kind of ['set', 'reset'] as const) {
      const m = passwordMail(kind, TO, LINK);
      const lines = m.text.split('\n');
      expect(lines).toContain(`Website: ${WEB_APP_URL}`);
      expect(lines).toContain(`Android: ${PLAY_STORE_URL}`);
      expect(lines).toContain(`iPhone and iPad: ${APP_STORE_URL}`);
      for (const url of [WEB_APP_URL, PLAY_STORE_URL, APP_STORE_URL]) expect(m.html).toContain(`<a href="${url}">`);
    }
  });

  it('names the app in full once and describes none of what it does', () => {
    for (const kind of ['set', 'reset'] as const) {
      const { text } = passwordMail(kind, TO, LINK);
      expect(text).toContain('Sabeel Institute LMS (Learning Management System)');
      expect(text).not.toMatch(/recording|assignment|class/i);
    }
  });

  it('points to the administrators, and never says the address does not receive replies', () => {
    for (const kind of ['set', 'reset'] as const) {
      const { text } = passwordMail(kind, TO, LINK);
      expect(text).toContain(`please reach out to ${APPS_HELP_ADDRESS}. Please do not reply to this email.`);
      expect(text).not.toContain('does not receive replies');
    }
    expect(APPS_HELP_ADDRESS).toBe('admin@oursabeel.com');
  });

  it('closes in the institute’s words', () => {
    for (const kind of ['set', 'reset'] as const) expect(passwordMail(kind, TO, LINK).text.endsWith('JazakAllahu khayran,\n\nSabeel Institute')).toBe(true);
  });

  it('says the same thing in both parts', () => {
    const m = passwordMail('set', TO, LINK);
    const shown = m.html!
      .replace(/<a href="[^"]*">([^<]*)<\/a>/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');
    for (const paragraph of m.text.split('\n\n').filter((p) => p !== LINK && !p.startsWith('Website: '))) expect(shown).toContain(paragraph);
    for (const line of m.text.split('\n').filter((l) => /^(Website|Android|iPhone and iPad): /.test(l))) expect(shown).toContain(line.split(': ')[0]);
  });

  it('writes one line per paragraph, and nothing of Firebase in the words', () => {
    for (const kind of ['set', 'reset'] as const) {
      const m = passwordMail(kind, TO, LINK);
      for (const p of m.text.split('\n\n')) if (!p.startsWith('Website: ')) expect(p).not.toContain('\n');
      expect(m.text.replace(LINK, '')).not.toMatch(/firebase/i);
      expect(m.subject).not.toMatch(/firebase/i);
    }
  });

  it('tells a new student how to sign in once it is set, and the link’s limits', () => {
    const { text } = passwordMail('set', TO, LINK);
    expect(text).toContain('The link works once, within an hour.');
    expect(text).toContain('sign in with fatima@example.com');
  });

  it('escapes a name that would otherwise be markup', () => {
    const { html } = passwordMail('reset', { name: 'Eve <script>x</script>', email: 'eve@example.com' }, LINK);
    expect(html).not.toContain('<script>');
    expect(html).toContain('Assalamu Alaikum Eve &lt;script&gt;x&lt;/script&gt;,');
  });

  it('greets without a name when the account has none', () => {
    expect(passwordMail('reset', { name: '', email: 'x@example.com' }, LINK).text.startsWith('Assalamu Alaikum,\n')).toBe(true);
  });

  it('composes as multipart/alternative, from the apps’ sender', () => {
    const m = parseMessage(composeMessage(passwordMail('set', TO, LINK), { name: 'Sabeel Apps No Reply', address: 'apps-noreply@oursabeel.com' }, new Date(0)));
    expect(m.headers.get('content-type')).toMatch(/^multipart\/alternative;/);
    expect(m.headers.get('to')).toBe('"Fatima Ahmed" <fatima@example.com>');
    expect(m.text?.replace(/\r\n/g, '\n')).toContain(LINK);
  });
});

describe('plainMessage', () => {
  it('writes a list of links as one Caption: address line each, and as anchors in the HTML', () => {
    const m = plainMessage([{ links: [{ caption: 'A', label: 'one', link: 'https://a.example/' }, { caption: 'B', label: 'two', link: 'https://b.example/?x=1&y=2' }] }]);
    expect(m.text).toBe('A: https://a.example/\nB: https://b.example/?x=1&y=2');
    expect(m.html).toContain('<p>A: <a href="https://a.example/">one</a><br>\nB: <a href="https://b.example/?x=1&amp;y=2">two</a></p>');
  });

  it('refuses a listed link that is not http(s)', () => {
    expect(() => plainMessage([{ links: [{ caption: 'x', label: 'x', link: 'javascript:alert(1)' }] }])).toThrow(/not a link/);
  });

  it('refuses a link that is not http(s)', () => {
    expect(() => plainMessage([{ link: 'javascript:alert(1)', label: 'x' }])).toThrow(/not a link/);
    expect(() => plainMessage([{ link: 'https://ok.example/a b', label: 'x' }])).toThrow(/not a link/);
  });
});

describe('who a link is for', () => {
  const student = { email: 'f@example.com', disabled: false, customClaims: { role: 'student', status: 'active' } };

  it('is an active student, and nobody else', () => {
    expect(isLinkable(student)).toBe(true);
    expect(isLinkable({ ...student, disabled: true })).toBe(false);
    expect(isLinkable({ ...student, customClaims: { role: 'student', status: 'disabled' } })).toBe(false);
    expect(isLinkable({ ...student, customClaims: { role: 'manager', status: 'active' } })).toBe(false);
    expect(isLinkable({ ...student, customClaims: { role: 'admin', status: 'active' } })).toBe(false);
    expect(isLinkable({ ...student, customClaims: undefined })).toBe(false);
    expect(isLinkable({ ...student, email: undefined })).toBe(false);
  });

  it('sets a password for an account that never had one, and resets one otherwise', () => {
    expect(linkKind({ providerData: [] })).toBe('set');
    expect(linkKind({ providerData: [{ providerId: 'password' }] as never })).toBe('reset');
  });
});

describe('validateLinkEmail', () => {
  it('takes an address, trimmed and lower case, and refuses anything else in one sentence', () => {
    expect(validateLinkEmail({ email: '  Fatima@Example.COM ' })).toBe('fatima@example.com');
    for (const email of [undefined, '', 'fatima', 'fatima@', '@example.com', 'a b@example.com', `${'a'.repeat(250)}@example.com`, 42]) {
      expect(() => validateLinkEmail({ email }), String(email)).toThrow('Enter the email address your teacher registered.');
    }
  });
});
