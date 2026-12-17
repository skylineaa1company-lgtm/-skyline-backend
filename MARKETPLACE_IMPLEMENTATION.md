# Community ICP Templates — backend implementation

This implementation is based on the repository files in this checkout (`3d85b87`). It is local-only; it has not been deployed or pushed.

## Included behavior

- Authenticated template discovery, safe previews, owner library and unlocked library.
- Publish a template only from a completed `Lead` owned by the current user. The server copies and validates the stored ICP; it does not accept company/contact data or an ICP payload from the client.
- Template access/unlock is separate from search delivery charges. Research is billed only after completion for the delivered-company count, with a per-job ledger idempotency key.
- `templateId` is accepted by both JSON and SSE search endpoints. The backend resolves the template and checks ownership/unlock, then passes a server-loaded ICP snapshot through request validation into the actual `Free.js` pipeline. The chosen template id/version and ICP are stored with the search job and delivered lead.
- Template use metrics, ratings-after-use, reports, creator edits/new versions, unpublishing, and admin moderation endpoints.

## Paid unlock configuration and database prerequisite

No creator-reward percentage was specified, so paid unlocks fail closed unless `MARKETPLACE_CREATOR_REWARD_BPS` is explicitly set to an integer from `1` through `10000` (basis points; for example, `1000` means 10%). The unset/default value is `0`, which keeps free templates available while paid unlocks return `503 PAID_UNLOCKS_NOT_CONFIGURED`. This avoids silently choosing a creator/platform split. Creator shares are paid in Skyline bonus credits, using the existing 90-day credit-pack validity rule; fractional credit amounts accrue in milli-credit units.

Credit debits and unlock accounting use MongoDB transactions. The configured `MONGODB_URI` must connect to a MongoDB replica set or sharded cluster that supports transactions. The repository connection does not reveal whether the deployment database meets this requirement; confirm before enabling the endpoints.

Template prices are whole credits from 0 through 50. This is an implementation guardrail, not a product-endorsed price menu. Paid-template creation can be moderated before publishing.

## Routes

Mounted under `/api/templates`:

- `GET /discover`, `GET /mine`, `POST /`
- `POST /:id/unlock`, `GET /:id/use`, `GET /:id`
- `POST /:id/new-version`, `PATCH /:id`, `POST /:id/unpublish`
- `POST /:id/rating`, `POST /:id/report`

Admin routes (all inherit the repository's existing `requireAdmin` middleware) are under `/api/admin/templates`: `GET /pending`, `PATCH /:id/review`, `GET /reports`, and `PATCH /reports/:id`.

For a search, send the existing `q` plus optional `templateId` to either `POST /api/search` or `POST /api/search/stream`. Do not send `structuredIcp`; it is fetched and verified by the server.

## Verification status

Every JavaScript file passed `node --check`. The repository has no test script or tests in the inspected checkout. No MongoDB integration, transaction, authorized-session, API, or end-to-end tests have run. No deployment or GitHub push has occurred.
