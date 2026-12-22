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
- OAuth sessions last as long as they are used. Each refresh rotates the refresh
  token, which expires after 90 days without use, and a 30-second concurrent retry
  window absorbs a client's retry. Authorization codes are single-use. The upstream
  OneBill session is refreshed automatically per-user via leased refresh.

## Tools

Read tools, always available:

| Tool | What it answers |
|---|---|
| `find_subscriber` | "What is Acme's account number?" Search by name, number, email |
| `get_subscriber` | Full account detail: contacts, addresses, status, billing config |
| `list_invoices` | Invoices for an account, for balance and history questions (`all_pages` reads every page) |
| `get_invoice` | One invoice, as XML (line items) or PDF (the document) |
| `list_documents` | Invoices, statements, and the collections notices before a suspension |
| `list_orders` | Orders for one account, or for all visible accounts with `all_accounts: true` |
| `subscription_report` | Every subscription on an account with ProductCode, PricePlanCode (the USOC), plan, quantity, status and price, in one call (`all_pages` reads every page) |
| `validate_order` | Dry-run a subscription change; OneBill checks its rules and saves nothing |
| `run_onebill_report` | Any named OneBill report (read-only, never exported), for reports no named tool covers |
| `account_summary` | Account, recent invoices, and documents in one call |
| `find_user` | OneBill portal logins by username or role |
| `call_onebill_api` | Any `/rest/` GET no named tool covers |

Write tools, on when `ONEBILL_ENABLE_WRITES=true` (it is, in production). Each one requires
`confirm: true` and a `reason`, asks the signed-in user to approve the exact call where the client
supports MCP elicitation (a failed or declined prompt sends nothing), runs as that user so OneBill's
own roles apply, and writes an audit log line with the user, tool, arguments and reason. A write is
never retried, and an HTTP 200 whose `validationResponse` refuses is reported as an error.

| Tool | What it does |
|---|---|
| `post_payment` | Record a CASH or ECHECK payment against one account or one invoice. Card and direct debit are refused |
| `create_order` | Add, change or cancel subscriptions. Runs `validate_order` first and places nothing if OneBill refuses |
| `reprint_invoice` | Reprint an invoice, keeping its number. Can re-send the invoice email |
| `regenerate_invoice` | Rebuild an invoice from current data, keeping its number and dates |
| `generate_bill` | Bill an account now. Creates a real invoice |

Reads are retried twice on a 429, 502, 503, 504 or network failure; writes are not.

Not built yet: credits and adjustments (the published API has no adjustment endpoint to call) and
account edits (OneBill replaces the whole subscriber record on a PUT, so an edit has to round-trip
the entire record and has not been proven safe).

## Development

```bash
npm install
npm run typecheck
npm test
```

Local stdio mode connects directly to OneBill using a single user's credentials
from `.env`:

```bash
cp .env.example .env
# fill in ONEBILL_USERNAME and ONEBILL_PASSWORD
npm run dev
```

Hosted HTTP mode starts the authorization server and `/mcp` transport on port
8080. It needs the tenant variables and `MCP_SESSION_SECRET` (at least 32 bytes) in
the environment, and it refuses to start without them:

```bash
npm run serve
```

This repository does not deploy anything. The hosted service is built from a
pinned commit of it and deployed by `phoneware/monorepo`; see
[`DEPLOY.md`](DEPLOY.md). Licensed under [MIT](LICENSE).
