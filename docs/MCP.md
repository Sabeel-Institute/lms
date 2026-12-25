# The MCP server: the LMS for AI assistants

A teacher or an administrator connects Claude, ChatGPT or a coding agent to
`https://oursabeel-lms.web.app/mcp`, signs in with Google, and the assistant
reads the LMS as them. It changes nothing. Setting it up, for people: Help →
Connecting an AI assistant, for staff on the website and in the phone apps; for agents: `app/public/llms.txt`.

```mermaid
sequenceDiagram
  participant A as Assistant
  participant H as Hosting
  participant M as mcp function
  participant B as Person's browser
  participant F as Firestore
  A->>H: POST /mcp, no token
  H->>M: rewrite
  M-->>A: 401, where to sign in
  A->>M: POST /oauth/register, its return address
  A->>B: open /oauth/authorize with a PKCE challenge
  B->>M: Google sign-in, then /oauth/approve
  M->>F: live Auth record and staff record agree?
  M-->>B: single-use code, back to the assistant
  A->>M: /oauth/token, code and verifier
  M-->>A: access token (1 hour), refresh token (90 days)
  A->>M: tool call
  M->>F: still staff? then the reads
  M-->>A: the answer
```

## The pieces

| File (`functions/src/`) | What it holds |
|---|---|
| `mcp.ts` | The one HTTP function: routes, metadata, the 401 |
| `mcpSignIn.ts` | The LMS's words and rules for app-kit's sign-in, which has the registration, the page, the codes and the tokens |
| `mcpAccess.ts` | Who may connect, asked on every call |
| `mcpVersions.ts` | The answer in the version of the protocol the assistant speaks |
| `mcpRecords.ts` | What may be read: the only door the tools have to the database |
| `mcpAnswers.ts` | Documents turned into answers: names, dates, states |
| `mcpTools.ts` | The eleven tools and the instructions |
| `mcpFiles.ts` | Links to files, and what a PDF, Word, PowerPoint or text file says |
| `mcpWorkbooks.ts` | The Excel exports, as a link and as text |

## Rules it keeps

- **Staff only, and only while they are.** Every call reads the Auth record
  and the `staffUsers` record. Disabling somebody ends their assistant's access
  with the next call; enabled again, it works again (Faisal, 2026-12-24). A
  student is refused.
- **What a teacher sees in the app, no more.** The Admin SDK is not held by
  `firestore.rules`, so `MCP_READS` lists the collections the tools may read
  and `rules.mcp.test.ts` holds it to exactly the ones the rules let a teacher
  list. A student's draft and bookmark are on neither. The audit log follows
  the rule's own arms (`mayReadEntry`), held the same way.
- **Read-only.** No tool can write: `mcp.test.ts` fails on a write in the
  files the tools are made of. The function holds the media bucket's read key
  and not the write one. The server's own writes are hashes of codes, tokens
  and download tickets.
- **Any assistant may connect, and the sign-in page says where the key goes.**
  Google proves who is signing in, not who asked: the code goes to whoever
  started the sign-in. So the page names a web assistant by its address, never
  by the name it registered under, and warns when the address is not one it
  knows (`ASSISTANT_HOSTS` in app-kit: Claude and ChatGPT; add another there to
  drop the warning). A program on a computer can be shown only as what it calls itself.
- **The person may be on another device than the assistant.** A cloud assistant
  has a web address to return to, wherever the person is. One running on a
  computer waits on that computer's own 127.0.0.1, which a phone cannot reach,
  so after signing in the page also offers a line to copy and paste to it.
- **The app's figures.** Every state and count comes from the functions the
  screens and the workbooks use (`packages/shared`): `buildTodayQueue`,
  `courseStudentStats`, `workTally`, `describeAuditEntry`. A figure is never
  worked out a second way here.
- **Links expire.** Files an hour, recordings twelve, a workbook fifteen
  minutes. The workbook is built when its link is opened and kept nowhere.
- **Class media never passes through the function.** A recording is a link. A
  document or picture up to 10 MB in all is read, so an assistant that cannot
  open links can still say what a student wrote.
- **What was asked is not logged**: the tool's name and the person's uid are.

`mcpCodes`, `mcpTokens` and `mcpDownloads` hold hashes with `expireAt`; a TTL
policy (`firestore.indexes.json`) deletes them. No client reads them.

## Adding to it

Widen a tool before adding one: an assistant picks better among eleven
than thirty. A new collection goes in `MCP_READS`, and the rules test says whether
a teacher may read it. A new field of an answer belongs in `mcpAnswers.ts`.
The sign-in is app-kit's, one for the LMS and Kanban
(`docs/DESIGN-ASSISTANT-SIGN-IN.md` there): a change to it goes there, and
people connected before it stay connected.
The MCP library is loaded on the first call, never at the top of a file: every
function ships in one bundle (`bundleExternals.test.ts`).

**Each assistant is answered in the version of the protocol it speaks**
(`mcpVersions.ts`, the same file in the Kanban app): 2026-07-28, and the ones
before it that begin with `initialize`, which an assistant may keep for months
after connecting. `@modelcontextprotocol/server` serves them all;
`@modelcontextprotocol/sdk` is here for the tests alone, as the client those
assistants run.

**A tool's name, inputs and description are held by
`functions/test/integration/mcpTools.json`.** A ChatGPT workspace shows its
people the tools as its administrator last accepted them, so a change to one
waits there for a refresh. Change one on purpose, rerun the test with `-u`, and
say so in the pull request.

**Go forward from a release that added a version, not back.** An assistant that
has settled on the newer version has its calls refused by code that does not
know it, until its person starts a new conversation.

## Trying it locally

`npm run test:emulator` drives it all: the sign-in over HTTP, the tools through
the MCP client. By hand, against the running emulators and a seeded world:

```sh
claude mcp add --transport http lms-local \
  "http://127.0.0.1:$(npx sabeel-ci ports functions)/demo-sabeel-lms/us-central1/mcp/mcp"
```

## Deploying

Indexes first (the TTL policies), then the functions, then the web: Hosting's
rewrites name a function that must exist. The first deploy of `mcp` needs its
public invoker bound (`docs/DEPLOY.md`, "First-deploy traps"). Then, on the
live site: a call without a token must answer 401 with the setup text.

```sh
curl -s -X POST https://oursabeel-lms.web.app/mcp -H 'content-type: application/json' -d '{}'
```
