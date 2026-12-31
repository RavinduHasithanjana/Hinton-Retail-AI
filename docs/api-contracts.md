# Hinton Retail — API Contracts

Base URL: `/api/v1` · Auth: `Authorization: Bearer <access JWT>` unless noted · Refresh: `Authorization: Bearer <refresh JWT>` on `/auth/refresh` only.

## 1. Conventions

### Response envelope (all success responses)

```json
{
  "data": { ... },            // object, array, or null
  "meta": { ... }             // optional: pagination etc.
}
```

### Pagination, sorting, filtering

List endpoints take `page` (1-based), `pageSize` (default 25, max 100),
`sortBy` (`field` or `-field` for DESC), and field filters
(`?status=active&branchId=...`). `meta` returns:

```json
{ "pagination": { "page": 1, "pageSize": 25, "total": 132, "totalPages": 6 } }
```

### Errors

Consistent machine-readable envelope + RFC 7807-style codes:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",   // see codes below
    "message": "Human-readable summary",
    "requestId": "req_9f2a…",
    "details": [ { "path": "email", "message": "Invalid email" } ]  // validation only
  }
}
```

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 422 | Zod validation failed (details[]) |
| `UNAUTHENTICATED` | 401 | Missing/expired/invalid token |
| `FORBIDDEN` | 403 | Authenticated but lacks permission |
| `NOT_FOUND` | 404 | Resource absent **or belongs to another tenant** (no tenant probing) |
| `CONFLICT` | 409 | Duplicate/uniqueness violation, or state conflict |
| `ACCOUNT_LOCKED` | 423 | Temporary lockout (retryAfterMinutes in details) |
| `RATE_LIMITED` | 429 | Too many attempts/requests |
| `IDEMPOTENCY_REPLAY` | 409 | Idempotency key reused with different body |
| `INTERNAL` | 500 | Unexpected failure (requestId for log correlation) |

### Cross-cutting headers

- `X-Request-Id` — generated per request (pino correlation, echoed in errors).
- `Idempotency-Key` — required on POSTs with financial effect (Phase 2+); optional now.
- 429 responses carry `Retry-After`.

### Status codes for auth

Login failure returns 401 with generic message (no user enumeration).
`mustChangePassword: true` in login response forces the change flow.

## 2. Phase 1 endpoints (implemented)

### Auth — `/api/v1/auth`

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/auth/register` | public | Organization bootstrap: org + branch + warehouse + owner user, one transaction |
| POST | `/auth/login` | public | `{ organizationSlug, email, password }` → tokens |
| POST | `/auth/pin/login` | public | `{ deviceKey, pin }` → branch-bound POS session (device must be registered) |
| POST | `/auth/refresh` | refresh JWT | Rotate refresh, issue new access; revoked/rotated token → 401 + family revoked |
| POST | `/auth/logout` | bearer access | Revoke session (this device) |
| POST | `/auth/logout-all` | bearer access | Revoke all sessions of the user |
| GET | `/auth/sessions` | bearer access | List own active sessions |
| DELETE | `/auth/sessions/:id` | bearer access | Revoke one own session |
| POST | `/auth/password/forgot` | public | Issue reset token (transport in Phase 4) |
| POST | `/auth/password/reset` | public | Consume reset token, set new password, revoke all sessions |
| POST | `/auth/password/change` | bearer access | Old + new password; rotates own sessions |
| GET | `/auth/me` | bearer access | Current user, org, roles, **effective permissions** |

**Login response**

```json
{
  "data": {
    "accessToken": "…15-min JWT…",
    "refreshToken": "…opaque…",
    "expiresIn": 900,
    "user": { "id": "…", "email": "…", "fullName": "…", "organizationId": "…" },
    "mustChangePassword": false
  }
}
```

### Organizations — `/api/v1/organizations`

| Method | Path | Permission |
|---|---|---|
| GET | `/organizations/me` | any authenticated |
| PATCH | `/organizations/me` | `organization.settings.manage` |
| GET | `/organizations/me/settings` | `organization.settings.manage` |

### Branches — `/api/v1/branches`

| Method | Path | Permission |
|---|---|---|
| GET | `/branches` | `branches.read` |
| POST | `/branches` | `branches.manage` |
| GET | `/branches/:id` | `branches.read` |
| PATCH | `/branches/:id` | `branches.manage` |
| GET | `/branches/:id/warehouses` | `branches.read` |
| POST | `/branches/:id/warehouses` | `branches.manage` |

### Users — `/api/v1/users`

| Method | Path | Permission |
|---|---|---|
| GET | `/users` | `users.read` |
| POST | `/users` | `users.manage` |
| GET | `/users/:id` | `users.read` |
| PATCH | `/users/:id` | `users.manage` |
| POST | `/users/:id/roles` | `users.manage` (grant role, optional branchId) |
| DELETE | `/users/:id/roles/:roleId` | `users.manage` |
| POST | `/users/:id/deactivate` | `users.manage` (revokes sessions too) |
| POST | `/users/:id/unlock` | `users.manage` |
| PATCH | `/users/:id/password` | `users.manage` |
| PATCH | `/users/:id/pin` | `users.manage` (cashier PIN set/reset) |

### Roles — `/api/v1/roles`

| Method | Path | Permission |
|---|---|---|
| GET | `/roles` | `roles.read` |
| GET | `/roles/:id` | `roles.read` |
| POST | `/roles` | `roles.manage` (custom role from permission catalog) |
| PATCH | `/roles/:id/permissions` | `roles.manage` (non-system roles only) |
| GET | `/permissions` | `roles.read` (the catalog) |

### Audit — `/api/v1/audit`

| Method | Path | Permission |
|---|---|---|
| GET | `/audit-logs` | `audit.read` (paginated, filter by action/user/entity/date) |

### Health

`GET /health` → `{ "data": { "status": "ok", "database": "up", "time": "…" } }`

## 3. Standard error fields per endpoint

- Login/refresh: `UNAUTHENTICATED` (generic message), `ACCOUNT_LOCKED` (with `retryAfterMinutes`), `RATE_LIMITED`.
- Create user: `CONFLICT` on duplicate email within org.
- Role grant: `VALIDATION_ERROR` if role belongs to another org.

## 4. Later-phase endpoints (committed shapes)

- `/api/v1/products`, `/inventory`, `/sales`, `/purchases`, `/suppliers`, `/customers`, `/quotations`, `/payments`, `/cheques`, `/accounting`, `/expenses`, `/deliveries`, `/reports`, `/promotions`, `/crm`, `/notifications`, `/sync`
- `/api/v1/ai/conversations` — SSE streaming with tool-call audit; AI recommendations approve/reject endpoints under `/api/v1/ai/recommendations/:id/approve` (permission: `ai.actions.approve`).
- Financial mutations carry `Idempotency-Key`; sales returns/voids reference the original invoice id and never edit it.
- Swagger/OpenAPI: the live specification is served at `/api/docs` (generated from the source-controlled `openapi.yaml` per phase).

## 5. Phase 4 endpoints (implemented)

All routes require `Authorization: Bearer …`; permissions are enforced server-side and mirrored in the desktop route guards. Numbers travel as strings.

### Quotations — `/api/v1/quotations` (quotations.read / quotations.write / quotations.approve)
- `GET /?status=&customerId=&page&pageSize` — lazily expires stale `sent` quotes past `valid_until`. Response rows include `quoteNo`, `status` (`draft|sent|accepted|rejected|expired|converted`), `priceKind`, `total`, `revision`, `validUntil`.
- `GET /:id` — detail with `items[]` (incl. `isAlternative`, snapshot pricing) and `revisions[]` audit trail.
- `POST /` `{branchId, customerId?, customerName?, priceKind, items[{productId, qty, discountPct, isAlternative?, note?}], deliveryCharge, validDays, notes?}` → 201. Prices/tax recomputed from DB tier prices — client prices are never trusted.
- `POST /:id/revise` `{items[…]}` (plus any optional overrides) → 200. Omitted fields (customer, tier, delivery charge, notes, validity window) are preserved from the original; revision increments and each state is snapshotted immutably.
- `POST /:id/send` · `POST /:id/accept` (quotations.approve) · `POST /:id/reject {reason}` (quotations.approve)
- `POST /:id/convert` (sales.write) → 201 `{quotation, invoice}` — creates a real POS sale (cash for the quote total, credit fallback for credit customers), marks the quote `converted` with `convertedInvoiceId`; idempotent per quote (`409` on second attempt).

### Deliveries — `/api/v1/deliveries` (deliveries.read / deliveries.manage)
- `GET /vehicles` · `POST /vehicles {regNo, model?, capacity?}` · `GET /drivers` · `POST /drivers {name, phone, licenseNo?}`
- `GET /?status=&q=&scheduledDate=&page&pageSize` — dispatch board ordering: dispatched first, then scheduled, pending, delivered, failed.
- `GET /:id` — detail with `items[{productId, productName, qty, deliveredQty}]`, `proof`, `attempts`, `failureReason`.
- `POST /` `{branchId, customerId?, customerName, address, zone?, phone?, deliveryCharge?, scheduledDate?, notes?, items[{productId, qty, note?}], salesInvoiceId?, quotationId?}` → 201 (`DLV-xxxxxx`, status `pending`).
- `POST /:id/schedule {vehicleId, driverId, scheduledDate?}` — from `pending` or `failed` (rebooked retry runs).
- `POST /:id/dispatch` — reserves outstanding stock (`inventory_balances.qty_reserved`); increments `attempts`.
- `POST /:id/pod {receiverName, nicNo?, note?, deliveredQty?[{productId, qty}]}` — partial allowed; explicit lines post `sale` movements (`ref_type='delivery'`) and release their reservations; omitted `deliveredQty` delivers all remaining; status becomes `delivered` when nothing is outstanding.
- `POST /:id/fail {reason}` — releases reservations; run can be re-scheduled. · `POST /:id/cancel` — from pending/scheduled/failed.

### Promotions — `/api/v1/promotions` (promotions.read / promotions.manage)
- `GET /?status=&page&pageSize` — lazy auto-`ended` by `endsOn`; rows include `productNames[]`.
- `POST /` `{name, promoType (percent|fixed|bulk|bundle|package), value, minQty?, bundlePrice (required for bundle/package), startsOn?, endsOn?, customerScope (all|retail|wholesale|contractor), marginFloorPct, productIds[], anchorProductId?, notes?}` → 201; anchor must be among `productIds`.
- `PATCH /:id` `{status? (active|paused|ended), endsOn?, notes?}` → 200.

### CRM — `/api/v1/crm` (crm.read / crm.manage)
- `GET /leads?status=&q=` · `POST /leads {name, phone, source, interest?, nextFollowupAt?, notes?}` → 201 (`UNIQUE (org, phone)` → `409`). List is follow-up-date first.
- `PATCH /leads/:id {status? (new|contacted|qualified|converted|lost), interest?, nextFollowupAt?, assignedTo?, notes?}` → 200.
- `GET /followups?customerId=` · `POST /followups {customerId, channel (call|visit|whatsapp|email), summary, nextFollowupAt?}` → 201.
- `GET /inactive-customers?days=60` — no purchases in `days`, with `lastPurchaseAt` and `lifetimeValue` for win-back campaigns.

### Notifications — `/api/v1/notifications` (notifications.read)
- `GET /?unreadOnly=&limit=` — rows plus `meta.unreadCount` (the desktop bell badge source).
- `POST /generate` — scans low stock (≤ min level, top 20), cheques due ≤ 3 days + overdue, credit overdue invoices, offline sync conflicts; deduplicated per `(kind, refId, day)`.
- `POST /read {ids?}` — mark specific notifications or all unread.

## 6. Phase 6 endpoints (implemented) — Hinton AI

All routes need `ai.use`; each tool additionally enforces its own business
permission at execution time. Answers carry an `answerKind`
(`actuals | forecast | recommendation | explanation`) so the UI labels
forecasts and proposals truthfully. Every tool call is logged to
`ai_tool_logs` (tool, arguments, row count, latency, user, conversation).

### Conversations & chat
- `GET /ai/tools` — the caller's RBAC-filtered tool catalog + `meta.llmNarration` (whether an LLM narration layer is configured).
- `GET /ai/conversations` · `POST /ai/conversations {title?}` → 201
- `GET /ai/conversations/:id` — detail with `messages[]` (incl. `answerKind`, `toolCalls`).
- `POST /ai/conversations/:id/messages {content}` — **SSE** (`text/event-stream`): events `user` (echo), `tool` ({tool, rowCount, latencyMs}), `answer` ({message}), `error`, `done`. Deterministic planner maps natural language to exactly one tool; unknown questions return a capability explanation (never invented figures). A permission-blocked tool produces an explanation naming the missing permission.
- System report threads are read-only for chat.

### Direct tool execution
- `POST /ai/tools/:name/execute {arguments}` — run one tool directly (the desktop report buttons); enforces the tool's own permission.

### Recommendations (human-approval queue)
- `GET /ai/recommendations?status=&kind=&page&pageSize` — PENDING proposals with evidence payloads (e.g. reorder: available, min level, 30-day avg demand, proposed qty, rationale).
- `POST /ai/recommendations/:id/approve` · `POST /ai/recommendations/:id/reject` `{note?}` — needs `ai.actions.approve`; the only path that settles a proposal; deciding twice → `409`.

### Automated reports
- `POST /ai/reports/generate {period: daily|weekly|monthly}` → 201 — runs RBAC-trimmed report sections and stores the result as a system conversation message.
- `GET /ai/reports` — system report threads with latest summary.

### Tool catalog (17 tools)
`sales_summary`, `top_products`, `stock_status`, `low_stock_list`,
`reorder_recommendation`, `demand_forecast`, `receivables_summary`,
`payables_summary`, `cash_position`, `cash_flow_projection`,
`profit_summary`, `expense_summary`, `customer_insights`,
`supplier_insights`, `promotion_effectiveness`, `business_simulation`,
`risk_alerts`.
