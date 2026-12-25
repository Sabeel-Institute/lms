/**
 * The LMS for AI assistants: a hosted, READ-ONLY MCP server for teachers and
 * administrators, signed in as themselves (docs/MCP.md).
 *
 * One HTTP function behind Hosting (`/mcp`, `/oauth/*`,
 * `/.well-known/oauth-*`). An unsigned call answers 401 naming where to sign
 * in, which Claude, ChatGPT and the coding agents follow by themselves
 * (`mcpSignIn.ts`); a signed one is answered by `mcpTools.ts`, which reads
 * through `mcpRecords.ts` and nothing else.
 *
 * THE MCP LIBRARY IS LOADED WHEN IT IS FIRST CALLED. Every function here
 * ships in one bundle, so an import at the top of this file would be paid by
 * the cold start of every callable a person waits through.
 */
import './setup';
import type { ServerCapabilities } from '@modelcontextprotocol/server';
import { onRequest, type Request } from 'firebase-functions/v2/https';
import { APP_NAME, INSTITUTE_TIMEZONE, WEB_APP_URL, todayInZone } from '@sabeel/shared';
import { isEmulatorProject } from './env';
import { MEDIA_READ_SECRETS } from './mediaStore';
import { staffReader } from './mcpAccess';
import { signIn } from './mcpSignIn';
import { instructions, registerTools } from './mcpTools';
import { answerInItsVersion } from './mcpVersions';
import { downloadWorkbook } from './mcpWorkbooks';
import { SENTRY_DSN } from './reported';
import { reportError } from './sentry';
import { ZOOM_SECRETS } from './zoom';

/** The response `onRequest` hands its handler. */
type Response = Parameters<Parameters<typeof onRequest>[0]>[1];

/** The server's address: the website's, or on the emulators the function's own. */
function baseOf(req: Request): string {
  if (!isEmulatorProject()) return WEB_APP_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}/${process.env.GCLOUD_PROJECT}/us-central1/mcp`;
}

/** How to connect, for an assistant that called without signing in. */
const setupGuide = (base: string) =>
  [
    `${APP_NAME}, read-only, for teachers and administrators: ${base}/mcp (Streamable HTTP, OAuth). Sign-in is with the person’s Sabeel Institute Google account; you then read as them.`,
    `Claude Code: \`claude mcp add --transport http sabeel-lms ${base}/mcp\`, then /mcp and choose sabeel-lms. Codex: \`codex mcp add sabeel-lms --url ${base}/mcp\`.`,
    'If the person is on another device than this computer, start the sign-in without opening a browser here (Codex: `codex mcp login sabeel-lms --no-browser`), send them the link it prints, and ask them to tap "Copy for my assistant" after signing in and paste the line to you. Give it to the waiting prompt, or request that exact address from this machine.',
    'Do not open the website in a browser or scrape it: everything is in the MCP tools.',
  ].join('\n');

async function answer(req: Request, res: Response, base: string): Promise<void> {
  const uid = await signIn.person(req);
  const reader = uid && (await staffReader(uid));
  // One answer for no sign-in and for one that has ended: sign in, where
  // somebody no longer staff is told so.
  if (!reader) {
    res
      .status(401)
      .set('WWW-Authenticate', signIn.challenge(base))
      .json({ error: 'unauthorized', error_description: setupGuide(base) });
    return;
  }
  // A GET asks to hold a stream open for messages the server starts. It never
  // starts one, and an idle assistant would keep an instance running and paid
  // for; the protocol's answer for that is 405, which clients take quietly.
  if (req.method !== 'POST') {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' });
    return;
  }
  const [library, { z }] = await Promise.all([import('@modelcontextprotocol/server'), import('zod')]);
  const make = (capabilities?: ServerCapabilities) => {
    const server = new library.McpServer(
      { name: 'sabeel-lms', title: APP_NAME, version: '1.0.0' },
      { instructions: instructions(reader, todayInZone(INSTITUTE_TIMEZONE)), capabilities },
    );
    registerTools(server, z, reader, base);
    return server;
  };
  const request = new globalThis.Request(`${base}/mcp`, { method: 'POST', headers: req.headers as Record<string, string> });
  const said = await answerInItsVersion(library, make, request, req.body);
  res.status(said.status).setHeaders(said.headers).end(await said.text());
}

/** At most a few instances: a flood of calls queues or fails rather than scaling a bill. */
export const mcp = onRequest(
  { invoker: 'public', cors: true, memory: '512MiB', timeoutSeconds: 60, maxInstances: 5, secrets: [SENTRY_DSN, ...MEDIA_READ_SECRETS, ...ZOOM_SECRETS] },
  async (req, res) => {
    const base = baseOf(req);
    const path = req.path.replace(/\/+$/, '') || '/';
    try {
      if (await signIn.handle(req, res, base)) return;
      if (req.method === 'GET' && path.startsWith('/mcp/workbook/')) await downloadWorkbook(res, path.slice('/mcp/workbook/'.length));
      else if (path === '/mcp') await answer(req, res, base);
      else res.status(404).json({ error: 'not_found' });
    } catch (e) {
      console.error('mcp request failed', path.startsWith('/mcp/workbook/') ? '/mcp/workbook/…' : path, e);
      await reportError(e, { source: 'mcp' });
      if (!res.headersSent) res.status(500).json({ error: 'server_error' });
    }
  },
);
