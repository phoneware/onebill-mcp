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
- Issued tokens live in Firestore, so a redeploy or a scale event does not log
  everyone out.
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

   # HMAC signing key for OAuth codes and cookies
   openssl rand -hex 32 | tr -d '\n' | gcloud secrets create onebill-session-secret --data-file=- --project=phoneware-edge
   ```

4. **IAM** for the Cloud Run runtime service account:
   `roles/secretmanager.secretAccessor` on those three secrets, and
   `roles/datastore.user` for the Firestore token store.

5. **DNS.** `mcp.onebill.phoneware.cloud` CNAME to `ghs.googlehosted.com`, in
   `phoneware/monorepo` at `infra/terraform/godaddy.tf` beside the other `mcp.*`
   records, plus the Cloud Run domain mapping.

## Deploying

Push to `main`. `.github/workflows/deploy.yml` authenticates via WIF and runs
`gcloud builds submit --config=cloudbuild.yaml`. Cloud Build runs `npm ci`,
`npm run typecheck`, and `npm test` before building the image, so a red suite
never reaches Cloud Run.

## Verifying

```bash
# Unauthenticated: expect 401 with a WWW-Authenticate pointing at the metadata
curl -s -i -X POST https://mcp.onebill.phoneware.cloud/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -5

# Discovery documents resolve
curl -s https://mcp.onebill.phoneware.cloud/.well-known/oauth-authorization-server | jq
curl -s https://mcp.onebill.phoneware.cloud/.well-known/oauth-protected-resource | jq

# Health, which also reports whether writes are exposed
curl -s https://mcp.onebill.phoneware.cloud/health | jq
```

Then connect a client, sign in as a real OneBill user, and call
`find_subscriber` with a known company name.

## Turning on writes

`ONEBILL_ENABLE_WRITES=false` in `cloudbuild.yaml` is deliberate. Flipping it
exposes `reprint_invoice`, `regenerate_invoice`, and `generate_bill`, which
respectively can email a customer, replace a customer-facing document, and
create a real collectable invoice. That is a business decision, not a
configuration tweak: change it in `cloudbuild.yaml` in a PR that says who asked.
