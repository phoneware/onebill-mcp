# OneBill MCP Server

An [MCP](https://modelcontextprotocol.io) server for **OneBill**, the billing
platform behind Phoneware invoicing, collections, and suspension. It gives an
AI client the billing face of the business: billing accounts, invoices,
documents, and orders, with the write operations that can charge or email a
customer held behind a switch.

```
https://mcp.onebill.phoneware.cloud/mcp
```

- Deploy and security model: [`DEPLOY.md`](DEPLOY.md)
- Working in this repo: [`CLAUDE.md`](CLAUDE.md)

## Why it exists

Billing questions are the ones that arrive with a customer already on the phone.
"Why did they get suspended over a penny." "Which invoice did that payment land
on." "Send them the March bill again." Answering any of those meant a human in
the OneBill portal, so nothing downstream could be automated and no agent could
help with the first tier of billing support.

Two facts about OneBill's behavior explain most of those calls, and both are
built into this server's instructions so an agent leads with them:

- **Payments apply to the oldest outstanding invoice**, regardless of what the
  customer intended to pay.
- **Collections is not balance-sensitive.** A one cent residual runs the full
  notice cycle to suspension exactly like a ten thousand dollar balance.

## Authentication

OneBill authenticates with a username and a **SHA-256 hashed** password against
an OAuth2 *password* grant, with the client id and secret in the query string
and an `X-OB-Tenant-Identifier` header on every call. MCP clients expect a
browser redirect. So this server **is** an OAuth 2.1 authorization server: it
renders a login page, exchanges what you type there for a OneBill bearer, and
issues you an opaque token of its own.

Consequences worth stating plainly:

- Your OneBill password never enters the MCP transport, never reaches the model,
  and is never stored. Only the bearer OneBill issued is persisted.
- Every user signs in as themselves, so OneBill's own roles and permissions
  still apply. There is no shared service account.
- Only the **tenant** credential (host, client id/secret, tenant identifier) is
  operator-held, in Secret Manager, injected by Cloud Run.

## Tools

Read tools, always available:

| Tool | What it answers |
|---|---|
| `find_subscriber` | "What is Acme's account number?" Search by name, number, email |
| `get_subscriber` | Full account detail: contacts, addresses, status, billing config |
| `list_invoices` | Invoices for an account, for balance and history questions |
| `get_invoice` | One invoice, as XML (line items) or PDF (the document) |
| `list_documents` | Invoices, statements, and the collections notices before a suspension |
| `list_orders` | Orders, optionally for one account |
| `account_summary` | Account, recent invoices, and documents in one call |
| `find_user` | OneBill portal logins by username or role |
| `call_onebill_api` | Any `/rest/` GET no named tool covers |

Write tools, only when `ONEBILL_ENABLE_WRITES` is set, and annotated
destructive so clients prompt:

| Tool | Why it is gated |
|---|---|
| `reprint_invoice` | Can re-send the invoice email to the customer |
| `regenerate_invoice` | Rebuilds a customer-facing document |
| `generate_bill` | Creates a real, collectable invoice |

`call_onebill_api` exists because OneBill's surface varies by tenant
configuration and is wider than any catalog. It is GET-only and scoped to
`/rest/`, so it can widen what an agent can *see* without widening what it can
*do*.

## Running locally

```bash
cp .env.example .env    # fill in the tenant credential
npm install
npm run dev             # stdio, single user from ONEBILL_USERNAME/PASSWORD
npm run serve           # HTTP with the OAuth gate, http://localhost:8080
```

`npm test` runs the suite; `npm run typecheck` is the gate CI enforces.

## Response shapes

OneBill publishes a developer guide but no machine-readable spec, and its REST
services return loosely-typed JSON that varies by tenant. This client therefore
types the envelope, what we send, how paging maps, what an error carries, and
passes response bodies through rather than inventing field-level interfaces that
would quietly rot. Tools shape only what they need.

## Deploy

CI/CD only. Push to `main` triggers
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which
authenticates to `phoneware-edge` via Workload Identity Federation and runs
`gcloud builds submit`. Cloud Build gates on typecheck and tests before it
builds. Never deploy from a workstation.
