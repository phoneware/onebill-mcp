# Deploy and security model

Cloud Run in `phoneware-edge`, `us-central1`, behind an OAuth 2.1 gate.
**Deploys run in CI, from `phoneware/monorepo`. Never from a workstation.**

## Security model

- The service is public ingress because MCP clients reach it directly. `/mcp`
  is bearer-gated by the authorization server inside the app.
- The **tenant** credential (OneBill client id and secret) lives in Secret
  Manager and is injected by Cloud Run. It is never in the repo, never in a
  client config, and never returned by any endpoint.
- The **user** credential is typed into the login page this server renders,
  exchanged immediately for a OneBill bearer, and discarded. It is never
  stored, logged, or passed to the model.
- Issued tokens and upstream grants live in Firestore. A refresh token stays
  valid while it is used: each refresh rotates it, a 30-second concurrent retry
  window absorbs a client's retry, and it expires after 90 days without use
  (`REFRESH_TOKEN_IDLE_TTL_DAYS`). A redeploy or a scale event does not log
  anyone out.
- Pending sign-in state and authorization codes are sealed with AES-256-GCM
  under `MCP_SESSION_SECRET`. The OneBill session inside an authorization code is
  therefore not readable from the redirect that carries it.
- Each authorization code is single-use. A Firestore create-if-absent record
  claims it before tokens are issued. A second presentation is refused, and the
  family the first exchange issued is revoked.
- `MCP_SESSION_SECRET` is required. The server refuses to start unless it is at
  least 32 bytes and not a placeholder, so no instance can run on a key of its
  own. Rotating it ends in-flight sign-ins, whose lifetime is five minutes, and
  nothing else: refresh tokens are stored, not sealed.
- When OneBill no longer accepts a user, the refresh is refused with
  `invalid_grant`. The refresh token is not consumed and the family is kept, so
  the same client works again once OneBill accepts the user.
- Refresh tokens minted before the idle lifetime existed carry no last-use time.
  They count as used at their first refresh after a deploy, so a deploy signs no
  one out.
- The in-memory store is refused on Cloud Run (`K_SERVICE`). Startup fails
  without `GOOGLE_CLOUD_PROJECT`.

## Where the deployment lives

This repository holds only the code. The Phoneware deployment (Cloud Run service,
environment, secrets, identity, domain) is Terraform in `phoneware/monorepo`, at
`infra/terraform/onebill-mcp.tf`, and its image is built from a commit of this
repository pinned in `services/onebill-mcp/source.json` there. This repository
has no deploy pipeline and no cloud trust.

To ship a change: merge it here, then move the pinned commit in the monorepo.
Documented billing writes are enabled only by `ONEBILL_ENABLE_WRITES`. They require a
preview and single-use, actor-bound confirmation. Card and bank-number fields are refused.

## Running your own

Any host that runs the `Dockerfile` works. It needs a public HTTPS URL in
`MCP_BASE_URL`, `ONEBILL_HOST`, `ONEBILL_TENANT_ID`, `ONEBILL_CLIENT_ID`,
`ONEBILL_CLIENT_SECRET`, a random `MCP_SESSION_SECRET` of at least 32 bytes, and
`GOOGLE_CLOUD_PROJECT` for the Firestore token store. See `.env.example`.
