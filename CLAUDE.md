# OneBill MCP: agent guide

Hosted MCP server for OneBill, Phoneware's billing platform. `README.md` is the
overview, `DEPLOY.md` is the deploy and security detail, this file is how to
work in the repo.

## Layout

```
src/
  onebill-client.ts     the REST client: password grant, tenant header, paging
  server.ts             MCP wiring: list tools, dispatch, error translation
  tools/catalog.ts      the tool catalog, read tools and gated write tools
  auth/
    onebill-auth-provider.ts   OAuth 2.1 AS fronting OneBill's password grant
    stores.ts                  token and client persistence (memory / Firestore)
  http-server.ts        express app for the hosted transport
  http-entry.ts         Cloud Run entry
  index.ts              stdio entry, single user from env
```

## Build and test

```bash
npm install
npm run typecheck     # tsc --noEmit, CI gates on this
npm test              # vitest
npm run dev           # stdio
npm run serve         # HTTP on :8080
```

## The auth model, because it is the easy thing to get wrong

OneBill's `/oauth/token` is a password grant with three non-obvious rules:

1. The password is a **lowercase hex SHA-256 digest**, not plaintext.
2. `client_id` and `client_secret` ride in the **query string**, not a body.
3. Every request carries `X-OB-Tenant-Identifier`.

Miss any one and OneBill answers a flat `400 invalid_grant: Bad Credentials`
with nothing to distinguish a bad password from a bad tenant. `authenticate()`
therefore names the tenant and username in the error it raises, and
`onebill-client.test.ts` pins the hash and the parameter placement with a fixed
vector. Do not "simplify" those tests.

`invalid_client` means the app credential is wrong; `invalid_grant` means the
user credential is wrong. That distinction is the fastest triage you have.

## Conventions

- **Response bodies are `unknown`.** OneBill has no machine-readable spec and
  its shapes vary by tenant, so we type the envelope and pass bodies through.
  Resist adding field-level interfaces from one tenant's responses.
- **New read tool:** add it to `READ_TOOLS` in `tools/catalog.ts` with a
  description that says what question it answers, not what endpoint it calls.
- **New write tool:** it goes in `WRITE_TOOLS`, `readOnly: false`, and stays
  behind `ONEBILL_ENABLE_WRITES`. Anything that emails a customer or creates a
  charge is a write, including "reprint". `getToolCatalog` wraps every write
  tool in `guardWriteTool` (confirm, reason, audit log) and `server.ts` adds
  the user-approval prompt, so a write tool never checks those itself. Send
  writes through `client.write`, which turns an in-band `validationResponse`
  refusal into an error, and never retry one.
- **Handlers are async** even when validation is synchronous, so a bad argument
  rejects rather than throwing through the dispatch layer.
- **Never log a credential.** Not the plaintext, not the hash, not the bearer.
- **Deploys live in `phoneware/monorepo`** (`infra/terraform/onebill-mcp.tf`,
  `services/onebill-mcp/`), built from a pinned commit of this repo. This repo
  is public and has no deploy pipeline: merging here ships nothing until the pin
  moves. Never commit customer names, account numbers or credentials.

## Known gaps

- **Response shapes are unverified against production.** The client was written
  against a working OneBill client from `phoneware/netsapiens-usage-export-to-onebill`
  plus the developer guide, but the credentials in that repo are stale
  (`invalid_grant`), so no live call has confirmed field names. First task once
  working credentials exist: run each read tool against a real account and fix
  what the guide got wrong.
- **Write request shapes come from the published OpenAPI spec and the
  `dszp/n8n-nodes-onebill` node, not from a live call.** `post_payment` follows
  the spec's payment parameter table; `create_order` and `validate_order` use the
  closed element-field list that node sends. No write has been run against a
  tenant, because a test must not write to the live billing system. Prove each
  one with a real, intended action under the post-deploy gate in the PR.
- **Reports ride the web app's `ui-rest` gateway, not `/rest/`.** `subscription_report` and
  `run_onebill_report` POST to `/ui-rest/GatewayService/report/displayReports` with the same
  bearer and tenant header as the REST calls. That the gateway accepts our bearer was inferred from
  the web app, not confirmed: the first live call answers it, and a 401/403 from that path names the
  path in the error. `isExportCall` is pinned false in `runReport`; do not add an export or a
  generic `ui-rest` passthrough. Report response shapes are untyped on purpose, and `%25` is the
  literal "all" the page sends.
- **Account edits and adjustments are not built.** OneBill replaces the whole
  subscriber record on a PUT, so an edit means reading the full record and
  writing it back; the spec has no adjustment or credit endpoint.
- **Payments are written, not read.** (Payment history has no dedicated read tool.) OneBill exposes payment data through
  services this catalog does not name yet; reach them with `call_onebill_api`
  and promote to a named tool once the path is confirmed.
- **`OrderService` is assumed.** It appeared in exploratory probes, not in a
  confirmed call.
- **Channel-partner scoping is wired but unexercised.** `proxy_accountNumber`
  (set from `ONEBILL_PROXY_ACCOUNT`) lets one top-level login act for a dealer
  brand such as TVC or Tech4Life. The header goes out correctly; nobody has
  confirmed the behaviour against a real partner account. When per-user brand
  selection is needed, add it to the login page rather than to every tool.
- **This depends on the OneBill migration.** Per monorepo #396, the tenant
  control this needs arrives with that migration; the stale credentials are a
  symptom of the same thing, not a separate problem.
