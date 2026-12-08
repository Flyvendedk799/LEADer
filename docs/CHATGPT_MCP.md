# Connect ChatGPT / Dotto to LEADer

LEADer already has a Streamable HTTP MCP server and personal API tokens for
Claude Code and scripts. ChatGPT's hosted MCP client uses OAuth instead of
custom API-key headers. This integration adds an opt-in, static-client OAuth
2.1 authorization-code flow with PKCE, account consent and rotating refresh
tokens, reusing LEADer's existing owner-scoped API authorization.

## Deploy and connect (private installation)

1. Merge the PR, apply the Prisma migrations, deploy the web service and keep
   the worker running. Confirm `APP_URL=https://leader.mast3kmedia.dk` (or
   the actual public HTTPS origin), with no path or query. Set
   `LEADER_INTERNAL_URL` when the web server cannot reach itself via its
   port/public origin.
2. Create a unique client ID (e.g. `leader-chatgpt-private`) and a random
   client secret of at least 32 characters, stored only in the deployment's
   secrets and ChatGPT's OAuth connection settings. In ChatGPT Plugins,
   choose Add custom MCP server, URL
   `https://leader.mast3kmedia.dk/api/mcp`, OAuth (static credentials,
   not DCR/CIMD). Use the exact callback URI shown for that connection as
   `LEADER_MCP_REDIRECT_URI`; do not guess or register wildcard callbacks.
   Set `LEADER_MCP_CLIENT_ID` and `LEADER_MCP_CLIENT_SECRET` and redeploy.
   If the UI offers mixed authentication, discovery is anonymous and every
   actual tool requires OAuth. Scope: `leader:operate`.
3. Verify the protected resource metadata at
   `/.well-known/oauth-protected-resource/api/mcp` and authorization metadata
   at `/.well-known/oauth-authorization-server`. Confirm they point to the
   same HTTPS origin and advertise S256 PKCE.
4. Connect in ChatGPT. Sign in to LEADer in the browser, verify the consent
   screen and choose Allow. This grants read/write access only to the account
   you signed in as. Never paste tokens into a conversation.
5. Install the included private plugin/skill from `plugins/leader/` (package
   the entire directory, including `plugin.json`, `mcp.json`, assets and
   skills). The package uses the existing remote server, not a second hosted
   service. If the plugin installer needs static OAuth configuration, use the
   connection settings described above. Enable the resulting private plugin
   on Dotto, where the host supports it. Do not install a duplicate connector
   if the host can bind the skill to your existing LEADer connection.
6. Verify in the intended Dot conversation: call `leader_overview`,
   `leader_list_tasks` and `leader_list_deals`. Check the correct workspace,
   owner data and actual worker/provider state. No paid or external action is
   needed for this verification. For write testing, create one explicitly
   authorized test task, read it back, then mark it dismissed.

See the [OpenAI MCP connection guide](https://developers.openai.com/api/docs/guides/custom-mcp-server)
and [authentication guide](https://developers.openai.com/plugins/build/auth).
The repo package does not deploy the service or automatically install it on
a Dot. A live connection test is required before claiming access.

## Security and lifecycle

- OAuth is disabled until all three environment values and HTTPS APP_URL
  are configured; personal tokens continue to work.
- Only the registered client and exact redirect URI are accepted, with S256
  PKCE, five-minute single-use authorization codes, and an explicit same-
  origin consent POST by a real signed-in LEADer user. No dev bypass or bearer
  token can grant consent. The configured client secret authenticates token
  exchange, supporting both client_secret_basic and client_secret_post.
- Access expires after an hour; refresh credentials rotate atomically, with
  a 90-day inactivity window. Access tokens are existing opaque LEADer API
  tokens, not JWTs; the workspace API and MCP use the same ownership checks.
  Code and token hashes, not raw credentials, are stored. Revoking the
  "ChatGPT MCP (OAuth)" entry in Settings → Security → API access prevents
  further calls and refresh. Re-authorize if the refresh window expires.
- If you disable OAuth or rotate its static client secret, revoke any
  existing OAuth token entries too. Configure HTTPS and request rate limits
  for the OAuth endpoints in the deployment's reverse proxy.
- The generic workspace API tool excludes authentication, credential,
  personal-token and privileged cron endpoints. Account-level changes
  remain browser-only. Provider allowances still apply. No automatic
  contact, budget increase, or closed-source scraping is authorized by
  installing the plugin.
- Existing export responses are text-oriented through MCP. Download
  binary spreadsheet/PDF exports via the signed-in web app.

## Operational workflows

The bundled skill describes daily triage, search missions, queue management,
candidate evidence and scoring, conversion to deals, task follow-through,
workflow runs, settings, and budget checks. See [API.md](API.md) for route
coverage. Existing LEADer web/API logic remains authoritative.

## Validation before production

Run Prisma generation/migration in a disposable database, then run
`LEADER_OAUTH_TEST_DB=true npm run check:mcp-oauth` against that local database.
Also run `npm run typecheck`,
`npm run lint`, `npm run test`, and `npm run build`. Test OAuth discovery,
consent, PKCE code exchange, refresh, revocation and account isolation in
staging; confirm existing token clients still work. Only then link ChatGPT.

### Reproduce the local HTTP smoke check

Use a disposable localhost database with migrations applied. Run the dev
server on port 35439 with the following **test-only** values (never deploy
these as real credentials):

```bash
APP_URL=https://leader.example \
LEADER_MCP_CLIENT_ID=leader-test-client \
LEADER_MCP_CLIENT_SECRET=fake-local-secret-for-oauth-check-only \
LEADER_MCP_REDIRECT_URI=https://chatgpt.example/callback \
LEADER_INTERNAL_URL=http://127.0.0.1:35439 \
npm run dev -- --hostname 127.0.0.1 --port 35439
```

From another terminal, run `LEADER_OAUTH_TEST_DB=true npm run check:mcp-http`.
The check uses a fake account, does not follow the callback externally,
and exercises metadata, tool discovery, consent, code exchange, authorized
task creation/readback and token rotation. Discard the test database afterward.


For the destructive reset contract, against the same disposable local database
and dev server, run `LEADER_OAUTH_TEST_DB=true npm run check:candidate-reset`.
It verifies both disconnected-Google planner modes are rejected without a
mission or reservation, and demonstrates the reset's independent owner scope
and saved-deal confirmation against two fictional accounts. Never run this
test on production or a forwarded production database.
