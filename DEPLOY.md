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
- Issued tokens and upstream grants live in Firestore with permanent refresh
  tokens, family tracking, and a 30-second concurrent retry window, so a redeploy
  or a scale event does not log anyone out.
- `MCP_SESSION_SECRET` signs pending-authorization cookies and authorization
  codes. Without it the server generates an ephemeral key and says so loudly:
  logins then break across instances, which is the symptom to look for if the
  secret is missing.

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

   # 32+ random hex characters for signing cookies and auth codes
   openssl rand -hex 32        | gcloud secrets create onebill-mcp-session-secret --data-file=- --project=phoneware-edge
   ```

4. **Service account** `onebill-mcp@phoneware-edge.iam.gserviceaccount.com` has:
   - `roles/datastore.user` (Firestore tokens, clients, and upstream grants)
   - `roles/secretmanager.secretAccessor` on the three secrets above

5. **Cloud Run service** `onebill-mcp` in `us-central1`:
   - Memory: 512MiB, CPU: 1
   - Min instances: 0, Max instances: 3
   - Port: 8080
   - Ingress: all (public)
   - Service account: `onebill-mcp@phoneware-edge.iam.gserviceaccount.com`
   - Env vars:
     - `ONEBILL_HOST`: `https://phoneware.mycloudbill.com`
     - `ONEBILL_TENANT_ID`: `phoneware`
     - `ONEBILL_BASE_URL`: `https://mcp.onebill.phoneware.cloud`
     - `ONEBILL_ENABLE_WRITES`: `false` (until write tools are audited)
   - Secrets:
     - `ONEBILL_CLIENT_ID`: `onebill-client-id:latest`
     - `ONEBILL_CLIENT_SECRET`: `onebill-client-secret:latest`
     - `MCP_SESSION_SECRET`: `onebill-mcp-session-secret:latest`

6. **Custom domain**: `mcp.onebill.phoneware.cloud` maps to the Cloud Run
   service, with a Cloud DNS CNAME pointing to `ghs.googlehosted.com.`.

## Continuous deployment

GitHub Actions runs on every push to `main`:
1. Cloud Build builds the container image and pushes it to Artifact Registry.
2. `gcloud run services update` deploys the new image revision.

Rollback: deploy the previous image digest from Artifact Registry, or revert the
commit on `main`.
