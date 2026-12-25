import { describe, expect, it } from 'vitest';
import * as library from '@modelcontextprotocol/server';
import { z } from 'zod';
import { answerInItsVersion } from '../../src/mcpVersions';

const CURRENT = '2026-07-28';

/** A call as an assistant on `version` sends it. Every one has the same id, as every assistant's first call does. */
const call = (version: string) => {
  const envelope = { 'io.modelcontextprotocol/protocolVersion': CURRENT, 'io.modelcontextprotocol/clientCapabilities': {} };
  const current = version === CURRENT;
  return {
    request: new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': version,
        ...(current && { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'who_am_i' }),
      },
    }),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'who_am_i', arguments: {}, ...(current && { _meta: envelope }) } },
  };
};

describe('one instance answering several people at once', () => {
  /*
   * An instance holds many people's calls together. The Functions emulator
   * gives each call a process of its own, so they never meet in the
   * integration tests; here they do, all inside their tools before any answers.
   */
  it('gives each their own answer, on the old versions and the current one', async () => {
    const calls = ['2025-11-25', CURRENT].flatMap((version) => ['Mona', 'Otto', 'Sara'].map((person) => ({ version, person })));
    let waiting = 0;
    let answer = () => {};
    const everybodyIsIn = new Promise<void>((resolve) => (answer = resolve));

    const said = await Promise.all(
      calls.map(async ({ version, person }) => {
        const make = (capabilities?: library.ServerCapabilities) => {
          const server = new library.McpServer({ name: 'test', version: '1' }, { capabilities });
          server.registerTool('who_am_i', { inputSchema: z.object({}) }, async () => {
            waiting += 1;
            if (waiting === calls.length) answer();
            await everybodyIsIn;
            return { content: [{ type: 'text', text: person }] };
          });
          return server;
        };
        const { request, body } = call(version);
        const response = await answerInItsVersion(library, make, request, body);
        return { version, person: ((await response.json()) as { result: { content: { text: string }[] } }).result.content[0].text };
      }),
    );
    expect(said).toEqual(calls);
  });
});
