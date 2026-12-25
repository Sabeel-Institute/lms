/**
 * One MCP server, answered in the version of the protocol each assistant
 * speaks. Nothing is kept between requests: a server is made for each, so any
 * instance answers any request, in the middle of a conversation too.
 *
 * - THE CURRENT VERSION (2026-07-28), where every request names its version
 *   and there is no handshake. Subscriptions are refused and list changes not
 *   offered: a subscription is a request that never ends, and an idle
 *   assistant would keep an instance running and paid for, waiting for
 *   messages this server never sends.
 * - THE VERSIONS BEFORE IT, which begin with `initialize`. An assistant that
 *   connected with one may keep it for months, so these are answered as they
 *   always were, in plain JSON. The library's own handling of them (`legacy:
 *   'stateless'`) answers as an event stream, hence the transport made here.
 */
import type { McpServer, ServerCapabilities } from '@modelcontextprotocol/server';

type Library = typeof import('@modelcontextprotocol/server');

/** The answer to one POST, whose body is already parsed; `make` is called once for it. */
export async function answerInItsVersion(
  library: Library,
  make: (capabilities?: ServerCapabilities) => McpServer,
  request: Request,
  parsedBody: unknown,
): Promise<Response> {
  // Only the versions before the current one have `initialize`, whatever version
  // its headers name: a client may put its newest on every request, this one too.
  const connecting = (parsedBody as { method?: unknown } | undefined)?.method === 'initialize';
  if (!connecting && !(await library.isLegacyRequest(request, parsedBody))) {
    const server = make({ tools: { listChanged: false } });
    return library.createMcpHandler(() => server, { legacy: 'reject', maxSubscriptions: 0 }).fetch(request, { parsedBody });
  }
  const server = make();
  // Messages sent together can cancel one of their own, which the transport
  // would then wait for until the function times out. No other call is in reach.
  server.server.setNotificationHandler('notifications/cancelled', () => {});
  const transport = new library.WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody });
  } finally {
    await server.close();
  }
}
