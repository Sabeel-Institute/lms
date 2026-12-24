/**
 * The LMS for AI assistants: a hosted, READ-ONLY MCP server for teachers and
 * administrators, signed in as themselves (docs/MCP.md).
 *
 * One HTTP function behind Hosting (`/mcp`, `/oauth/*`,
 * `/.well-known/oauth-*`). An unsigned call answers 401 naming where to sign
 * in, which Claude, ChatGPT and the coding agents follow by themselves
 * (`mcpOauth.ts`); a signed one is answered by `mcpTools.ts`, which reads
 * through `mcpRecords.ts` and nothing else.
 *
 * THE MCP LIBRARY IS LOADED WHEN IT IS FIRST CALLED. Every function here
 * ships in one bundle, so an import at the top of this file would be paid by
 * the cold start of every callable a person waits through.
 */
import './setup';
import { onRequest, type Request } from 'firebase-functions/v2/https';
import { APP_NAME, INSTITUTE_TIMEZONE, WEB_APP_URL, todayInZone } from '@sabeel/shared';
import { isEmulatorProject } from './env';
import { MEDIA_READ_SECRETS } from './mediaStore';
import { MCP_ACCESS_MESSAGE, staffReader } from './mcpAccess';
import { MCP_SCOPE, approve, authorizePage, bearer, register, tokenEndpoint, type Response } from './mcpOauth';
import { instructions, registerTools } from './mcpTools';
import { downloadWorkbook } from './mcpWorkbooks';
import { SENTRY_DSN } from './reported';
import { reportError } from './sentry';
import { ZOOM_SECRETS } from './zoom';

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
  const token = await bearer(req);
  if (!token) {
    res
      .status(401)
      .set('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="${MCP_SCOPE}"`)
      .json({ error: 'unauthorized', error_description: setupGuide(base) });
    return;
  }
  const reader = await staffReader(token.uid, token.signedInAt);
  if (!reader) {
    res.status(403).json({ error: 'access_denied', error_description: MCP_ACCESS_MESSAGE });
    return;
  }
  // A GET asks to hold a stream open for messages the server starts. It never
  // starts one, and an idle assistant would keep an instance running and paid
  // for; the protocol's answer for that is 405, which clients take quietly.
  if (req.method !== 'POST') {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' });
    return;
  }
  const [{ McpServer }, { StreamableHTTPServerTransport }, { z }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('zod'),
  ]);
  // Stateless: a server and a transport per request, nothing kept between.
  const server = new McpServer(
    { name: 'sabeel-lms', title: APP_NAME, version: '1.0.0' },
    { instructions: instructions(reader, todayInZone(INSTITUTE_TIMEZONE)) },
  );
  registerTools(server, z, reader, base);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

/** At most a few instances: a flood of calls queues or fails rather than scaling a bill. */
export const mcp = onRequest(
  { invoker: 'public', cors: true, memory: '512MiB', timeoutSeconds: 120, maxInstances: 5, secrets: [SENTRY_DSN, ...MEDIA_READ_SECRETS, ...ZOOM_SECRETS] },
  async (req, res) => {
    const base = baseOf(req);
    const path = req.path.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
        res.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: [MCP_SCOPE], resource_name: APP_NAME });
      } else if (req.method === 'GET' && path.startsWith('/.well-known/oauth-authorization-server')) {
        res.json({
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: [MCP_SCOPE],
        });
      } else if (req.method === 'POST' && path === '/oauth/register') register(req, res);
      else if (req.method === 'GET' && path === '/oauth/authorize') authorizePage(req, res);
      else if (req.method === 'POST' && path === '/oauth/approve') await approve(req, res);
      else if (req.method === 'POST' && path === '/oauth/token') await tokenEndpoint(req, res);
      else if (req.method === 'GET' && path.startsWith('/mcp/workbook/')) await downloadWorkbook(res, path.slice('/mcp/workbook/'.length));
      else if (path === '/mcp') await answer(req, res, base);
      else res.status(404).json({ error: 'not_found' });
    } catch (e) {
      console.error('mcp request failed', path.startsWith('/mcp/workbook/') ? '/mcp/workbook/…' : path, e);
      await reportError(e, { source: 'mcp' });
      if (!res.headersSent) res.status(500).json({ error: 'server_error' });
    }
  },
);
