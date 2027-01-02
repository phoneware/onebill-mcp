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

- Your OneBill sign-in password is entered on the login page, not through the MCP
  transport, and is not stored. Password fields in other operations can pass through
  the MCP client, and are masked in previews and responses.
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
| `get_invoice` | One invoice: dates, account summary, payments and charge lines (paged), or the PDF |
| `invoice_totals` | Total invoiced on a date or date range: count, amount, amount still due, by date and status |
| `compare_billing_runs` | One invoice date against another: both totals, largest changes, new and missing accounts |
| `list_documents` | Invoices, statements, and the collections notices before a suspension |
| `list_orders` | Orders for one account, or for all visible accounts with `all_accounts: true` |
| `subscription_report` | Every subscription on an account with product code, price plan code (the USOC), quantity, status and recurring price, plus totals by plan, in one call |
| `validate_order` | Check an order for new subscription lines against OneBill's rules without placing it |
| `account_summary` | Account, recent invoices, and documents in one call |
| `find_user` | OneBill portal logins by username or role |
| `search_onebill_api` | Find documented API operations |
| `describe_onebill_api` | Inspect an operation's request and documentation |
| `call_onebill_api` | Invoke a documented read or a `/rest/` GET |
| `preview_onebill_change` | Preview a write and receive a single-use confirmation |
| `execute_onebill_change` | Execute the matching confirmed write as the signed-in user |

Writes are available only when enabled by the operator. Each write requires a preview and
explicit confirmation. The confirmation expires and can be used once, and changes run with
the signed-in user's OneBill permissions. Card and bank-number fields are refused.
Closing a subscriber cancels its subscriptions; reopening the account is documented, but
whether that restores subscriptions is not. Enter new subscription lines as orders in Omni
when appropriate. `validate_order` checks an order without placing it.

Every operation in the two published developer guides is reachable through `search_onebill_api`
and the `call`, `preview` and `execute` tools; `src/__tests__/api-coverage.test.ts` drives each
one. OSS (device management) has its own sign-in, made when the connector is connected, and
works only for a user OneBill has granted OSS access.

Responses keep dates, IDs, invoice and order numbers and phone numbers. Passwords, tokens,
card and bank-number fields, card numbers in text and labelled financial numbers are masked.

The invoice date filter (`fromDate` and `toDate` on the invoice list) is not in the developer
guide. OneBill ignores it unless both are given, so the totals refuse rows outside the range.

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
