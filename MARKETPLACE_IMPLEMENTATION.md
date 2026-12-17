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


## 8. Template-from-selection (select companies → template)

A second creation path alongside "Save as template" from a completed run: the user hand-picks
companies on the **Results** page (This-search feed) or the **Saved** page and pushes them into a
template. Privacy invariant is preserved: **only aggregate targeting criteria are stored on the
template — never company names, domains, or contacts.**

### Backend
- `Template.sourceJobId` is now optional (`default: ''`). Selection-derived templates store `''`
  (Saved-page flow) or their provenance run (Results-page flow).
- `TemplatePolicy.deriveIcpFromCompanies(rows)` / `sanitizeCompanySelection(rows)`:
  - `rows` = `{ industry?, city?, country?, employeeCount?, employeeRange? }` (firmographics only),
    1–80 rows. Company identity fields are ignored if sent.
  - Derives a full valid ICP: primary industry by vote, sub-industries (≤5), `locations.must_have`
    unique {city,country} (≤10), `company_size.min/max_employees` from counts + range parsing,
    empty `positive_signals`/`exclusions`, generic `search_intent`, `confidence: 0.8`,
    `clarification_required: false`. `icp_summary` is generated and contains **no digit runs**
    (long numeric strings can false-positive `TemplatePolicy`'s phone pattern); size bounds live
    only in numeric fields. Result passes `IcpBuilder.validateIcp` + `normalizeIcp`.
- `POST /api/templates` now accepts optional `companySelection` (the rows above):
  - With selection: ICP = `normalizeIcp(deriveIcpFromCompanies(rows))`; `sourceJobId` optional and,
    when given, verified as a completed owned search (provenance only).
  - Without selection: unchanged — `sourceJobId` required, server copies `Lead.icp`.

### Frontend
- **Results.js**: per-card checkboxes on the current feed (`selectionControl`, max 50),
  `state.selected`, selection bar (`#selectionBar #selectionCount #selectionHint
  #clearSelectionBtn #createTemplateBtn`) above the list. `openPublishModal` is mode-aware:
  with a selection it prefills title/summary from the aggregate profile and shows a
  `#publishMode` notice; `submitPublish` adds `companySelection` rows
  (`{industry, city, country, employeeCount, employeeRange}` from `record.d` + raw company).
  Whole-run path (no selection) unchanged.
- **Saved.js/Saved.html**: "Create template" button added to the existing report selection bar
  (same checkboxes, `MAX_REPORT_SELECTION` 50). Opens the same publish modal (new markup in
  Saved.html + modal styles in Saved.css), submits `companySelection` WITHOUT `sourceJobId`.
  Success toast points to Discover → My published templates.


## 9. Instant AI review + marketplace trust layer

Manual admin approval is replaced by an **instant AI review gate**; admins keep override power.

### Review flow
- Every submission (publish, edit-and-resubmit, new version) passes `TemplateAiReviewer.reviewSubmission()`
  synchronously (~3–8 s, hard timeout 12 s). Five gates: privacy (no real company/person names, emails,
  phones, URLs), safety, spam/scams, quality, sanity. Returns strict JSON `{decision, reason, gates}`.
- `runAiReviewGate(template)` (templateRoutes.js) applies the verdict:
  - `approve` → `status: 'published'`, `publishedAt=now`, `reviewedByAi=true`, `reviewNote=AI note`.
  - `reject`  → `status: 'rejected'`, `reviewedByAi=true`, `reviewNote=short user-facing reason`.
  - AI unavailable / timeout / unparseable → template **stays `pending_review`** (human admin queue).
    Nothing is ever auto-published by a failed or absent check.
- Per-account cap: max **5 submissions per hour** (429 `SUBMISSION_LIMIT`).
- `Template.reviewedByAi: Boolean` added; `publicCard` now exposes `reviewedByAi` + `reviewedAt`.

### Accept/reject feedback placement (all in-app)
1. **Submit-time result panel** — the publish modal (Results.js/Saved.js) switches to a result panel:
   green “Approved — live!” / red “Not approved + reason” / gray “In review queue” (AI fallback),
   with View-on-Discover / Edit-&-resubmit actions (`Discover.html?tab=mine` deep link).
2. **My published templates** — status chips + per-status review note (green ✓ AI approved · date /
   red “Why it was not approved: …” / gray in-queue note).
3. **Edit modal** — rejection reason pinned at top (`#editReason`); Save shows “AI reviewing…” then
   a status-aware toast.
4. **Public side** — “✓ Reviewed” badge on cards and drawer.

### Trust & safety layer (buyer-facing)
- **Trust Panel** (drawer): ✓ privacy checked, ✓ safety checked, provenance line
  (`Based on a real completed research run` vs `Derived from hand-picked example companies`),
  review date. Provenance comes from `detailPayload` (`provenance` field) — `sourceJobId` itself stays private.
- **Creator Reputation Strip** (drawer): templates published, average rating, total runs, member-since.
  Aggregated server-side (`creatorStatsFor`) and delivered inside `GET /:id` — no owner identity exposed.
- **Buyer protection — auto refunds**: `CreditService.refundTemplateUnlocks({templateId, reason})`
  refunds every paid unlock (idempotent via ledger `template-refund:<unlockId>` keys), reverses creator
  reward accruals, and writes `buyer_unlock_refund` ledger entries. Triggered by:
  owner `POST /:id/unpublish`, admin report `status: 'actioned'` takedown, admin review `reject`
  of a published template (admin can now also reject published listings — human override of the AI).

### Endpoints unchanged
Discover/mine/use/unlock/rating/report shapes unchanged apart from the new public fields
(`reviewedByAi`, `reviewedAt`) and detail additions (`provenance`, `creatorStats`, richer `reviewNote`).


## 10. Real paid unlocks (enabled)

Paid template unlocks are live by default: `CREATOR_REWARD_BPS` now defaults to
**7000 (70% creator / 30% platform)** in `CreditService.js`; override with
`MARKETPLACE_CREATOR_REWARD_BPS` (set 0 to disable paid unlocks — fail closed).

- Buyer flow (Discover drawer): **confirmation dialog before charging** —
  "Unlock for N credits? … Your balance after purchase: M credits." + buyer-protection
  reminder. Free templates skip the dialog ("Add to my library — free").
- After charging, the toast is a receipt: "Unlocked for N credits. M credits remaining."
  The drawer shows "You have N research credits." above the unlock button.
- 402 insufficient-credits now reports the actual balance.
- Creator rewards accrue per unlock (70%), convert to bonus credits with 90-day
  validity, and are reversed automatically by the buyer-protection refunds (section 9).


## 11. Creator earnings view ("My earnings")

- `GET /api/templates/earnings` — aggregates the marketplace ledger for the caller:
  `totalCredits`, `monthCredits`, `paidUnlocks`, `pendingCredits` (sub-credit remainder
  still converting), `byTemplate[]` (title, price, paid unlocks, earned credits, status),
  `recent[]` (last 10 reward events). Only counts `creator_reward_accrual` minus
  `creator_reward_clawback` entries — the accounting truth.
- Discover → My published templates shows an **earnings card** at the top
  (total earned, this month, paid unlocks, converting remainder, recent activity,
  70% share explainer) and a per-template "💰 Earned N credits from M paid unlocks" line.
- BUGFIX: `MarketplaceLedger` type enum now includes `buyer_unlock_refund` and
  `creator_reward_clawback` — without this, buyer-protection refund entries were
  rejected by schema validation (refunds silently failed). Redeploy backend if the
  previous package went live.
