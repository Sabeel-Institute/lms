/**
 * Signing an AI assistant in to the MCP server: MCP's own authorization
 * (OAuth 2.1 with PKCE and dynamic client registration), which Claude, ChatGPT
 * and the coding agents run by themselves.
 *
 * - `/oauth/authorize` is the institute's Google sign-in; the sign-in gates
 *   apply as they do on the website. After it, an assistant on the web gets
 *   the person sent back to it. One waiting on this computer's 127.0.0.1 gets
 *   them sent there, or, when it runs on another computer than the browser, a
 *   line to copy back: the page offers both.
 * - ANY ASSISTANT MAY CONNECT, AND THE PAGE SAYS WHERE THE KEY WILL GO.
 *   Google proves who is signing in, not who asked: the code goes to whoever
 *   started the sign-in, and registration is open, as the protocol has it. So
 *   the page names a web assistant by its address, never by the name it gave
 *   itself, and says plainly when that address is not one we know
 *   (`ASSISTANT_HOSTS`). A site calling itself Claude reads as the site it is.
 * - Nothing is stored that is not needed. A registration is not stored: its
 *   id carries its redirect addresses. A code lives five minutes and a token
 *   its lifetime, each kept only as a hash, with `expireAt`, which a Firestore
 *   TTL policy deletes on.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Request, onRequest } from 'firebase-functions/v2/https';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, getFirestore, type DocumentReference } from 'firebase-admin/firestore';
import { APP_NAME, ALLOWED_EMAIL_DOMAIN, COLLECTIONS, FIREBASE_WEB_CONFIG } from '@sabeel/shared';
import { isEmulatorProject } from './env';
import { MCP_ACCESS_MESSAGE, staffReader } from './mcpAccess';

/** The response `onRequest` hands its handler. */
export type Response = Parameters<Parameters<typeof onRequest>[0]>[1];

const ACCESS_TTL_MS = 3600 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
/**
 * How long a refresh token still answers once it has been used. An assistant
 * calls several tools at once, so after an hour two of its calls refresh with
 * the same token; and an answer can be lost on the way. With the token gone at
 * its first use, the slower call, or the lost answer, meant signing in again.
 */
const REFRESH_REUSE_MS = 2 * 60 * 1000;
export const MCP_SCOPE = 'lms.read';

/** The web assistants known by name, by the host of their callback. Any other is shown by its address, with a warning. */
const ASSISTANT_HOSTS: Readonly<Record<string, string>> = {
  'claude.ai': 'Claude',
  'claude.com': 'Claude',
  'chatgpt.com': 'ChatGPT',
};

/**
 * Desktop apps that take a sign-in back through an address of their own
 * (`cursor://…`) instead of a port on the machine. Listed, not allowed by
 * shape: the page follows this address, and `javascript:` has that shape too.
 */
const APP_SCHEMES: Readonly<Record<string, string>> = {
  'cursor:': 'Cursor',
  'vscode:': 'VS Code',
  'vscode-insiders:': 'VS Code',
  'windsurf:': 'Windsurf',
};

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const newSecret = () => randomBytes(32).toString('base64url');
/** When a stored secret stops working, twice: a number for the checks, and `expireAt` for the TTL policy that deletes it. */
export const expiry = (ms: number) => ({ expiresAt: Date.now() + ms, expireAt: Timestamp.fromMillis(Date.now() + ms) });

const db = () => getFirestore();

interface StoredCode {
  uid: string;
  /** When the person signed in, carried from the code to every token after it (`staffReader`). */
  signedInAt: number;
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}
export interface StoredToken {
  uid: string;
  signedInAt: number;
  clientId: string;
  kind: 'access' | 'refresh';
  expiresAt: number;
}

// ------------------------------------------------------------- registration

/** A client's registration, carried in its id: base64url JSON of its redirects and name. */
interface Client {
  r: string[];
  n: string;
}
const encodeClient = (c: Client) => `c1.${Buffer.from(JSON.stringify(c)).toString('base64url')}`;
function decodeClient(id: string): Client | null {
  if (!id.startsWith('c1.') || id.length > 4000) return null;
  try {
    const c = JSON.parse(Buffer.from(id.slice(3), 'base64url').toString('utf8')) as Client;
    return Array.isArray(c.r) && typeof c.n === 'string' ? c : null;
  } catch {
    return null;
  }
}

/** An address with its port left out: a program on a computer takes whichever is free when it asks (RFC 8252, 7.3). */
const portless = (uri: string) => {
  const u = new URL(uri);
  u.port = '';
  return u.href;
};

const isLoopback = (u: URL) => u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);

/** Where a code would be sent, as the sign-in page tells it. */
export type Target =
  /** A program waiting on the person's own machine: known only by what it calls itself. */
  | { kind: 'computer' }
  /** An app on this device, by its own address scheme. */
  | { kind: 'app'; name: string }
  /** A website: `name` when it is an assistant we know. */
  | { kind: 'site'; host: string; name: string | null };

/** Where a code to this address would go; null when it is no place for one: not encrypted, or not an address. */
export function redirectTarget(uri: unknown): Target | null {
  if (typeof uri !== 'string' || !URL.canParse(uri)) return null;
  const u = new URL(uri);
  if (isLoopback(u)) return { kind: 'computer' };
  if (Object.hasOwn(APP_SCHEMES, u.protocol)) return { kind: 'app', name: APP_SCHEMES[u.protocol] };
  // `claude.ai@evil.example` is evil.example; nothing honest is written so.
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return { kind: 'site', host: u.host, name: Object.hasOwn(ASSISTANT_HOSTS, u.host) ? ASSISTANT_HOSTS[u.host] : null };
}

export function register(req: Request, res: Response): void {
  const asked: unknown = req.body?.redirect_uris;
  // A client may list addresses for several of its surfaces; only the ones a
  // code could go to are registered, and one with none is refused.
  const uris = Array.isArray(asked) && asked.length <= 10 ? asked.filter((u): u is string => redirectTarget(u) !== null) : [];
  if (uris.length === 0) {
    res.status(400).json({
      error: 'invalid_redirect_uri',
      error_description: 'Give an https address, or one on the person’s own computer (http://127.0.0.1).',
    });
    return;
  }
  const name = typeof req.body.client_name === 'string' ? req.body.client_name.slice(0, 80) : 'An assistant';
  res.status(201).json({
    client_id: encodeClient({ r: uris, n: name }),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
}

// ------------------------------------------------------------------ sign-in

interface AuthRequest {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  /** What it calls itself, which anybody may call anything. */
  calledItself: string;
  target: Target;
}

/** The request an authorize page carries, checked against the client it names. */
function authRequest(p: Record<string, unknown>): AuthRequest | string {
  const clientId = String(p.client_id ?? '');
  const redirectUri = String(p.redirect_uri ?? '');
  const client = decodeClient(clientId);
  if (!client) return 'This assistant is not registered. Ask it to connect again.';
  const target = redirectTarget(redirectUri);
  const registered =
    client.r.includes(redirectUri) ||
    (target?.kind === 'computer' && client.r.some((r) => redirectTarget(r)?.kind === 'computer' && portless(r) === portless(redirectUri)));
  if (!target || !registered) return 'This assistant asked to return somewhere it did not register.';
  if (p.response_type !== undefined && p.response_type !== 'code') return 'Unsupported response type.';
  if (p.code_challenge_method !== 'S256' || typeof p.code_challenge !== 'string' || !p.code_challenge) {
    return 'This assistant did not send a PKCE challenge.';
  }
  return {
    clientId,
    redirectUri,
    challenge: p.code_challenge,
    state: String(p.state ?? ''),
    calledItself: client.n,
    target,
  };
}

/**
 * A name a program gave itself, made safe to stand inside our sentence: no
 * quotation mark to close ours with, no invisible character to turn the rest
 * of it round, and no longer than a name.
 */
const plainName = (s: string) =>
  s
    .replace(/[\p{C}\p{Zl}\p{Zp}"“”„«»]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40) || 'nothing';

/** Who is asking, said so that a site's own word for itself is never taken for who it is. */
function asking(r: AuthRequest): { who: string; warning: string | null } {
  if (r.target.kind === 'computer') return { who: `A program on a computer that calls itself “${plainName(r.calledItself)}”`, warning: null };
  if (r.target.kind === 'app') return { who: `${r.target.name}, on this device,`, warning: null };
  if (r.target.name) return { who: `${r.target.name} (${r.target.host})`, warning: null };
  return {
    who: `The website ${r.target.host}`,
    warning: `We do not know ${r.target.host}. Continue only if you were just connecting an assistant there yourself: signing in lets that website read every student’s record as you.`,
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A value written into the page's script: JSON that cannot close the script element. */
const inScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

function page(title: string, body: string, script = ''): string {
  // The brand's colours (docs/BRAND.md), written out: this page is outside the app and its theme.
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{margin:0;background:#F6EBDD;color:#3A2F28;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:440px;margin:8vh auto;padding:0 16px}h1{font-size:22px;margin:0 0 12px}
.card{overflow-wrap:anywhere;background:#FBF6F0;border:1px solid #DFD1C1;border-radius:12px;padding:20px}
button,a.btn{display:block;box-sizing:border-box;text-align:center;text-decoration:none;background:#83114F;color:#F9F2E9;border:0;border-radius:8px;padding:12px 16px;font-size:16px;width:100%;cursor:pointer;margin-top:12px}
.alt{background:#FBF6F0;color:#83114F;border:1px solid #83114F}button:disabled{opacity:.5}
.hint{color:#6A5748;font-size:14px;margin-top:12px}.err{color:#A32218}
textarea{width:100%;box-sizing:border-box;font:13px/1.4 ui-monospace,monospace;padding:8px;border:1px solid #C9B7A7;border-radius:8px;background:#fff;color:#3A2F28;margin-top:8px}
</style></head><body><main><div class="card"><h1>${esc(title)}</h1>${body}</div></main>${script}</body></html>`;
}

export function authorizePage(req: Request, res: Response): void {
  const r = authRequest(req.query as Record<string, unknown>);
  res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  if (typeof r === 'string') {
    res.status(400).send(page('Cannot connect', `<p class="err">${esc(r)}</p>`));
    return;
  }
  const params = { client_id: r.clientId, redirect_uri: r.redirectUri, code_challenge: r.challenge, state: r.state };
  const authPort = isEmulatorProject() ? (process.env.FIREBASE_AUTH_EMULATOR_HOST?.split(':')[1] ?? '') : '';
  const { who, warning } = asking(r);
  const script = `<script src="https://www.gstatic.com/firebasejs/12.0.0/firebase-app-compat.js"></script>
<script src="https://www.gstatic.com/firebasejs/12.0.0/firebase-auth-compat.js"></script>
<script>
const params = ${inScript(params)};
// NAMED, not the default app: this page has the website's own address, and
// signing the default app out here would sign out an LMS tab open beside it.
const auth = firebase.initializeApp(${inScript(FIREBASE_WEB_CONFIG)}, 'mcp').auth();
${authPort ? `auth.useEmulator('http://' + location.hostname + ':${authPort}');` : ''}
const $ = (id) => document.getElementById(id);
const phone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
const provider = new firebase.auth.GoogleAuthProvider();
provider.setCustomParameters({ hd: ${inScript(ALLOWED_EMAIL_DOMAIN)}, prompt: 'select_account' });
// A popup where the browser allows one; a full-page redirect where it does
// not (in-app browsers, some phones), which comes back to this same page.
auth.getRedirectResult().then((r) => r.user && finish(r.user)).catch((e) => show(e));
function show(e) { $('msg').textContent = e.message || String(e); $('go').disabled = false; }
$('go').onclick = async () => {
  $('go').disabled = true; $('msg').textContent = '';
  try {
    const cred = await auth.signInWithPopup(provider);
    await finish(cred.user);
  } catch (e) {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
      await auth.signInWithRedirect(provider); return;
    }
    show(e);
  }
};
async function finish(user) {
  $('go').disabled = true;
  try {
    const idToken = await user.getIdToken();
    // Kept no longer than it is needed, whatever the answer to it is.
    await auth.signOut();
    const r = await fetch(location.pathname.replace(/authorize$/, 'approve'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, idToken }),
    });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error_description || 'Could not connect.');
    if (out.goes === 'site') { location.href = out.redirect; return; }
    $('signin').hidden = true; $('done').hidden = false;
    $('back').href = out.redirect; $('line').value = out.redirect;
    // An app on this device is opened, with the button left for a prompt dismissed by mistake.
    if (out.goes === 'app') { $('elsewhere').hidden = true; $('once').hidden = true; location.href = out.redirect; return; }
    // On a phone the assistant is almost always elsewhere: the copy box first.
    if (phone) $('done').insertBefore($('elsewhere'), $('here'));
  } catch (e) { show(e); }
}
$('copy').onclick = async () => {
  $('line').select();
  try { await navigator.clipboard.writeText($('line').value); $('copied').textContent = 'Copied. Paste it to your assistant.'; }
  catch { $('copied').textContent = 'Select the text above and copy it.'; }
};
</script>`;
  res.send(
    page(
      'Connect your assistant to the LMS',
      `<div id="signin"><p><b>${esc(who)}</b> is asking to read ${esc(APP_NAME)} as you: courses, students, attendance, recordings, assignments, grades and handouts. It can change nothing.</p>${warning ? `
<p class="err"><b>${esc(warning)}</b></p>` : ''}
<p class="hint">Continue only if you started this from your own assistant. What it reads, students’ names and work included, goes to that assistant.</p>
<p class="hint">${esc(MCP_ACCESS_MESSAGE)} Sign in with your ${esc(ALLOWED_EMAIL_DOMAIN)} Google account.</p>
<button id="go">Sign in with Google</button><p id="msg" class="hint err"></p></div>
<div id="done" hidden><p>You're signed in. One last step, depending on where your assistant runs:</p>
<div id="here"><p class="hint"><b>It is on this device:</b></p><a id="back" class="btn">Return to my assistant</a></div>
<div id="elsewhere"><p class="hint"><b>It runs on another computer</b> (for example, you're on your phone, controlling a session on your computer): copy this line and paste it to your assistant.</p>
<textarea id="line" rows="4" readonly></textarea><button id="copy" class="alt">Copy for my assistant</button><p id="copied" class="hint"></p></div>
<p id="once" class="hint"><b>Never send this line to a person.</b> Whoever has it can read every student's record as you. It works once, for five minutes, and belongs only in the assistant you are connecting yourself.</p></div>`,
      script,
    ),
  );
}

/** The signed-in person agrees: a single-use code for the assistant that asked. */
export async function approve(req: Request, res: Response): Promise<void> {
  const r = authRequest({ ...req.body, code_challenge_method: 'S256' });
  if (typeof r === 'string') {
    res.status(400).json({ error: 'invalid_request', error_description: r });
    return;
  }
  let uid: string;
  const signedInAt = Date.now();
  try {
    uid = (await getAuth().verifyIdToken(String(req.body.idToken ?? ''), true)).uid;
  } catch {
    res.status(401).json({ error: 'access_denied', error_description: 'Sign-in failed. Try again.' });
    return;
  }
  if (!(await staffReader(uid, signedInAt))) {
    res.status(403).json({ error: 'access_denied', error_description: MCP_ACCESS_MESSAGE });
    return;
  }
  const code = newSecret();
  await db()
    .collection(COLLECTIONS.mcpCodes)
    .doc(sha(code))
    .set({ uid, signedInAt, clientId: r.clientId, redirectUri: r.redirectUri, challenge: r.challenge, ...expiry(CODE_TTL_MS) });
  const to = new URL(r.redirectUri);
  to.searchParams.set('code', code);
  if (r.state) to.searchParams.set('state', r.state);
  res.json({ redirect: to.toString(), goes: r.target.kind });
}

// ------------------------------------------------------------------- tokens

/**
 * A new access and refresh token for `uid`, stored hashed. The refresh token
 * `used` to get them ends shortly, in the same write, so a failure before it
 * leaves the assistant with one that still works.
 */
async function issue(
  { uid, clientId, signedInAt }: Pick<StoredToken, 'uid' | 'clientId' | 'signedInAt'>,
  used: { ref: DocumentReference; expiresAt: number } | null,
) {
  const access = newSecret();
  const refresh = newSecret();
  const tokens = db().collection(COLLECTIONS.mcpTokens);
  const batch = db().batch();
  batch.set(tokens.doc(sha(access)), { uid, clientId, signedInAt, kind: 'access', ...expiry(ACCESS_TTL_MS) });
  batch.set(tokens.doc(sha(refresh)), { uid, clientId, signedInAt, kind: 'refresh', ...expiry(REFRESH_TTL_MS) });
  // Never later than it already ended: used again, it is not renewed.
  if (used) batch.update(used.ref, expiry(Math.min(REFRESH_REUSE_MS, used.expiresAt - Date.now())));
  await batch.commit();
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: MCP_SCOPE };
}

/** Read a sign-in code and delete it in one transaction: single use. */
async function takeCode(secret: unknown): Promise<StoredCode | undefined> {
  const ref = db().collection(COLLECTIONS.mcpCodes).doc(sha(String(secret ?? '')));
  return db().runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (s.exists) tx.delete(ref);
    return s.data() as StoredCode | undefined;
  });
}

export async function tokenEndpoint(req: Request, res: Response): Promise<void> {
  const b = req.body ?? {};
  res.set('Cache-Control', 'no-store');
  const fail = (error: string, description: string) => void res.status(400).json({ error, error_description: description });
  let found: Pick<StoredToken, 'uid' | 'clientId' | 'signedInAt'>;
  let used: { ref: DocumentReference; expiresAt: number } | null = null;
  if (b.grant_type === 'authorization_code') {
    const code = await takeCode(b.code);
    if (!code || code.expiresAt < Date.now()) return fail('invalid_grant', 'The code is unknown or expired. Sign in again.');
    if (code.clientId !== b.client_id || code.redirectUri !== b.redirect_uri) return fail('invalid_grant', 'The code was issued to another client.');
    if (createHash('sha256').update(String(b.code_verifier ?? '')).digest('base64url') !== code.challenge) {
      return fail('invalid_grant', 'PKCE verification failed.');
    }
    found = code;
  } else if (b.grant_type === 'refresh_token') {
    const ref = db().collection(COLLECTIONS.mcpTokens).doc(sha(String(b.refresh_token ?? '')));
    const refresh = (await ref.get()).data() as StoredToken | undefined;
    if (!refresh || refresh.kind !== 'refresh' || refresh.expiresAt < Date.now()) return fail('invalid_grant', 'Sign in again.');
    if (b.client_id && refresh.clientId !== b.client_id) return fail('invalid_grant', 'The token was issued to another client.');
    found = refresh;
    used = { ref, expiresAt: refresh.expiresAt };
  } else {
    return fail('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
  if (!(await staffReader(found.uid, found.signedInAt))) return fail('invalid_grant', MCP_ACCESS_MESSAGE);
  res.json(await issue(found, used));
}

/** The access token a request carries, as stored, or null. No header: no read at all. */
export async function bearer(req: Request): Promise<StoredToken | null> {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/i.exec(req.get('authorization') ?? '');
  if (!m) return null;
  const t = (await db().collection(COLLECTIONS.mcpTokens).doc(sha(m[1])).get()).data() as StoredToken | undefined;
  return t && t.kind === 'access' && t.expiresAt > Date.now() ? t : null;
}
