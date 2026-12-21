# Deploy and security model

Cloud Run in `phoneware-edge`, `us-central1`, behind an OAuth 2.1 gate.
**Deploys run in CI. Never from a workstation.**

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

## One-time setup

1. **Artifact Registry** repo `onebill-mcp` in `us-central1`. Tracked in
   `phoneware/monorepo` at `infra/terraform/main.tf` alongside `autotask-mcp`.

2. **Workload Identity Federation.** Add this repo to the deployer's principal
   set in `phoneware/monorepo` at `infra/terraform/github-actions.tf`, both in
   `attribute_condition` and as a `google_service_account_iam_member`.

3. **Secrets** in `phoneware-edge`:

   ```bash
   # OneBill tenant credential, from the OneBill admin console
   printf %s "<client-id>"     | gcloud secrets create onebill-client-id     --data-file=- --project=phoneware-edge
   printf %s "<client-secret>" | gcloud secrets create onebill-client-secret --data-file=- --project=phoneware-edge

   # At least 32 random bytes, for sealing pending sign-in state and authorization codes
   openssl rand -hex 32        | gcloud secrets create onebill-session-secret --data-file=- --project=phoneware-edge
   ```

4. **Service account** `onebill-mcp@phoneware-edge.iam.gserviceaccount.com` has:
   - `roles/datastore.user` (Firestore: tokens, refresh families, upstream
     grants, clients, and used authorization codes)
   - `roles/secretmanager.secretAccessor` on the three secrets above

5. **Cloud Run service** `onebill-mcp` in `us-central1`. `cloudbuild.yaml` sets
   all of this on every deploy, and `--set-env-vars` replaces the environment
   wholesale, so the list there is the complete one:
   - Memory: 512MiB, CPU: 1
   - Min instances: 0, Max instances: 4
   - Port: 8080
   - Ingress: all (public)
   - Service account: `onebill-mcp@phoneware-edge.iam.gserviceaccount.com`
   - Env vars:
     - `ONEBILL_HOST`: `https://app.onebillsoftware.com` (also the host for the report tools' `ui-rest` gateway)
     - `ONEBILL_TENANT_ID`: `phoneware`
     - `MCP_BASE_URL`: `https://mcp.onebill.phoneware.cloud`
     - `GOOGLE_CLOUD_PROJECT`: the project (selects the Firestore store)
     - `ONEBILL_ENABLE_WRITES`: `true` (every write tool is guarded: confirm, reason, user approval where supported, audit log; `false` takes them all offline)
   - Secrets:
     - `ONEBILL_CLIENT_ID`: `onebill-client-id:latest`
     - `ONEBILL_CLIENT_SECRET`: `onebill-client-secret:latest`
     - `MCP_SESSION_SECRET`: `onebill-session-secret:latest`

6. **Custom domain**: `mcp.onebill.phoneware.cloud` maps to the Cloud Run
   service, with a Cloud DNS CNAME pointing to `ghs.googlehosted.com.`.

## Continuous deployment

GitHub Actions runs on every push to `main`:
1. Cloud Build runs the test gate, builds the container image, and pushes it to
   Artifact Registry.
2. `gcloud run deploy` deploys the new image revision.

Rollback: deploy the previous image digest from Artifact Registry, or revert the
commit on `main`.
