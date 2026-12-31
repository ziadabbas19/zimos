# API additions

What this branch adds on top of upstream `main` (as of `0dd31ce`, 2026-10-02),
for review before merging. Everything here is new files except the short list
under "Changes to existing files".

Conventions followed from the existing code: `Router({ mergeParams: true })`,
`authenticate` → `resolveTenant` → `requirePermission(...)`, Joi schemas passed
to `validate({ params, query, body })`, `asyncHandler` controllers, `AppError`
for domain errors, `recordAudit` on every mutation, money in minor units.

## Migrations

Numbered 130–133 so they run after upstream's `129-create-billing-payment-attempts`.

| # | Adds |
|---|---|
| 130 | `low_stock_threshold` on `product_variants` |
| 131 | `workspace_integrations`, `whatsapp_conversations`, `whatsapp_messages` |
| 132 | `automation_runs` |
| 133 | `cod_settlements`, `cod_settlement_lines` |
| 134 | `webhook_order_states`, `webhook_scan_cursors`, and the `updated_at` / due-delivery indexes outbound webhooks scan |

## New endpoints

All workspace routes are under `/api/v1/workspaces/:workspaceId`.

### COD settlements — `/settlements`
Records what a courier actually remitted for delivered COD orders, and turns
that into real payments.

| Method | Path | Notes |
|---|---|---|
| GET | `/settlements/summary` | due from couriers, received, fees, draft count |
| GET | `/settlements/unsettled` | delivered COD orders not on any settlement, grouped by carrier |
| GET | `/settlements` | `?status&limit&before` |
| GET | `/settlements/:settlementId` | with its order lines |
| POST | `/settlements` | `{ carrierCode, reference?, periodStart?, periodEnd?, notes?, lines:[{orderId, collectedAmount?, feeAmount}] }` |
| PATCH | `/settlements/:settlementId` | draft only |
| DELETE | `/settlements/:settlementId` | draft only |
| POST | `/settlements/:settlementId/confirm` | writes a captured `cod` payment per line, updates `amountPaid` and the financial state, then locks the settlement |

Reads need `financial_reports.view`, writes need `refunds.manage`. An order can
appear on only one settlement (unique index on `workspace_id, order_id`).
Errors: `ORDER_NOT_SETTLEABLE`, `COLLECTED_EXCEEDS_DUE`, `DUPLICATE_ORDER` (422),
`SETTLEMENT_CONFIRMED` (409), `SETTLEMENT_EMPTY` (422).

### Order automations — `/automations`
| Method | Path | Notes |
|---|---|---|
| GET/POST | `/automations` | rule list and create |
| PATCH/DELETE | `/automations/:ruleId` | |
| GET | `/automations/runs` | what fired, what was skipped, and why |

Triggers: `order.created`, `order.confirmed`, `order.rejected`,
`order.cancelled`, `order.shipped`, `order.out_for_delivery`,
`order.delivered`. Action: `whatsapp_template`. Tokens: `{{customer_name}}`,
`{{order_number}}`, `{{order_total}}`, `{{store_name}}`, `{{tracking_url}}`,
`{{city}}`. The engine is fired from `transaction.afterCommit` and never throws
into the request — a failed run is recorded, not raised.

### WhatsApp Cloud API — `/whatsapp`
| Method | Path | Notes |
|---|---|---|
| GET/PUT/DELETE | `/whatsapp/integration` | credentials are AES-256-GCM encrypted at rest (`INTEGRATIONS_ENCRYPTION_KEY`) and sealed before the token is checked with Meta; the response only ever returns a masked token. PUT needs the App Secret unless one is saved (422 `WHATSAPP_APP_SECRET_REQUIRED`). GET answers `planLocked`: with `WHATSAPP_REQUIRE_PLAN_FEATURE` and `PLAN_FEATURE_ENFORCEMENT` on, a first connection needs `whatsapp_confirmation` (403 `PLAN_FEATURE_REQUIRED`); a store already connected keeps its number |
| GET | `/whatsapp/conversations` | `?status&search&limit&before` |
| PATCH | `/whatsapp/conversations/:conversationId` | close / reopen |
| GET | `/whatsapp/conversations/:conversationId/messages` | |
| POST | `/whatsapp/messages` | free text inside the 24h window, otherwise an approved template |

Public webhook, outside the workspace mount:
`GET|POST /api/v1/webhooks/whatsapp/:workspaceId` — verified with
`X-Hub-Signature-256` against the app secret, using `req.rawBody`. Only
messages and statuses whose `metadata.phone_number_id` is the store's connected
number are kept; another number's (a second store on the same Meta app) are
logged, counted as `ignored` and answered 200. A message is stored once per
Meta id (unique index, migration 720).

A customer's "Confirm order" or "Cancel" counts only as an answer to the
`order_confirmation` message; a "yes" or "no" to any other message about the
order changes nothing. "Cancel" cancels only a cash-on-delivery order still
waiting for its confirmation; a cancel on an order past that point changes
nothing and notifies the team (`whatsapp/quickReplyConfirmation.js`).

### Server-side ad pixels — `/server-pixels`
| Method | Path | Notes |
|---|---|---|
| GET/PUT/DELETE | `/server-pixels/integration` | the Conversions API tokens for Meta, TikTok and Snapchat and the GA4 API secret, encrypted like the WhatsApp credentials and only ever returned masked |

A `Purchase` is sent server-side when an order is created (never for an order
still waiting for its online payment), with the order id as the event id so the
browser pixel's event dedupes against it. The public pixel IDs live in
`settings.tracking_pixels` (PATCH `/workspaces/:id`), and `GET /store/:workspaceId`
returns them in a read-only `tracking` block.

### API keys, public API and outbound webhooks
Full reference, with a signature-verification snippet, in `docs/public-api.md`.

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/api-keys` | list and create; the key (`zk_…`) is shown once, only its hash is stored. Scopes `orders:read`, `orders:write` |
| DELETE | `/api-keys/:keyId` | revoke |
| GET/POST | `/webhooks` | endpoints and the event catalogue; the signing secret is shown on create and on rotate |
| PATCH/DELETE | `/webhooks/:endpointId` | |
| POST | `/webhooks/:endpointId/rotate-secret`, `/test` | |
| GET | `/webhooks/:endpointId/deliveries` | the delivery log; `POST …/deliveries/:deliveryId/redeliver` resends one |

Public API, authenticated by the key (`Authorization: Bearer zk_…`), outside the workspace mount — `/api/v1/public`: `GET /me`, `GET /orders`, `GET /orders/by-number/:orderNumber`, `GET /orders/:orderId`, `GET /orders/:orderId/shipments`, `POST /orders/:orderId/confirmation`, `POST /orders/:orderId/cancel`, `POST /orders/:orderId/shipments`, `PATCH /orders/:orderId/shipments/:shipmentId`, `POST /orders/:orderId/cod-collected`.

Webhook events: `order.created`, `order.status_changed` (and `webhook.test`). Each request carries `X-Zimos-Signature: t=<unix>,v1=<HMAC-SHA256(secret, t + "." + body)>`. The module observes orders and shipments by `updated_at` instead of hooking each writer, so no order code was changed; `src/server.js` starts the loop (`WEBHOOKS_IN_PROCESS=false` leaves it to `scripts/dispatch-webhooks.js`).

### Orders export — `/orders/export`
| Method | Path | Notes |
|---|---|---|
| GET | `/orders/export/columns` | the columns a file can carry (English and Arabic labels) and the default set per row mode |
| GET | `/orders/export` | the orders list as a CSV file: the list's own `q`, `from`, `to`, `stage`, `sort` and state filters, plus `columns=a,b,c`, `rowPer=order|item`, `lang=en|ar` |

Needs `orders.view`. It pages through `orderService.listOrders`, so the file
and the screen always agree on which orders match; rows are streamed a page at
a time, up to 20,000 orders per file. UTF-8 with a BOM (Excel reads Arabic),
dates on the store's own timezone, amounts as decimals, and cells a spreadsheet
would run as a formula are neutralised. Each export is written to the audit log.

### Merchant records
| Method | Path | Notes |
|---|---|---|
| GET | `/audit-logs` | `?action&entityType&limit&before`, each entry with its actor |
| GET | `/invoices` | `?status&limit&before` |

### Fraud protection — `/fraud` (fraud-hardening)

| Method | Path | Notes |
|---|---|---|
| GET | `/fraud/capabilities` | any team member. `{ botProtection: { platformDefault }, ipIntel: { provider }, captcha: { provider }, visitorGate: { enabled }, networkDeliveryRate: { available }, checkoutOtp: { guard, whatsapp, sms } }`: which rules can act on this platform right now (`fraud/capabilities.js`). `networkDeliveryRate` follows `STORE_FEATURES` `delivery_odds_rules`, not `delivery_odds`, which only shows the chance |

Behaviour behind flags, each off by default (off = as before):

| Flag | What changes |
|---|---|
| `CHECKOUT_OTP_DELIVERY_GUARD_ENABLED` | `PATCH /workspaces/:id` switching phone codes on, moving them to another channel, or adding a rule whose action is `require_otp` answers 422 `OTP_CHANNEL_UNAVAILABLE` (details `[{ field, message, channel }]`) while that channel cannot deliver. At checkout and at the switch to COD, a code that reached no channel lets the order through with the risk flag and reason `otp_unavailable`; no lost order is filed and the store gets an `integration.failed` notification once a day |
| `COD_SWITCH_RECHECK_ENABLED` | `POST /store/:ws/orders/:id/payment/switch-to-cod` meets each fired rule's own action (`block`, `to_lost` refuse) and asks for a code (428 `OTP_REQUIRED`) when a fired rule's action is `require_otp` or the store sends codes for COD orders (`cod_only`); the code comes back in the same switch as `{ otpCode }` (422 `INVALID_CODE` / `EXPIRED`, 429 `TOO_MANY_ATTEMPTS`) |
| `VISITOR_GATE_ENABLED` | every public store route answers 423 `STORE_UNAVAILABLE` to an IP blocked with scope `visit`, and to a blocked country once an IP lookup answers |
| `IPV6_PREFIX_RULES_ENABLED` | the IP blocklist (orders, codes, visits), `min_minutes_between_cod_orders_per_ip` and the risk score's `ip_burst` compare an IPv6 address by its /64 |
| `SMS_ALLOWED_COUNTRIES` | an SMS to a number outside the list is not sent (logged failed); `POST /auth/verify-phone/request` answers 422 `SMS_COUNTRY_NOT_ALLOWED` before making a code |
| `SMS_PLATFORM_DAILY_CAP`, `SMS_STORE_DAILY_CAP` | past a cap an SMS is not sent (logged failed) and the console gets an `sms_cap` notification once a day per scope (migration 723, `sms_daily_usage`) |
| `VERIFY_PHONE_PER_IP_PER_DAY` | `POST /auth/verify-phone/request` answers 429 `OTP_RATE_LIMITED` past that many codes from one client in 24 hours |

Without a flag: the checkout and the cart refuse more than 1000 units of one
line (422 `VALIDATION_ERROR`), and an automation's `conditions.riskLevel`
takes `moderate` (`medium` is saved as `moderate`; a rule saved with it
matches moderate orders).

### Loyalty points — `/loyalty` (STORE_FEATURES `loyalty`)
| Method | Path | Notes |
|---|---|---|
| GET | `/loyalty` | adds `planLocked` (switching on would be refused) and `frozen` / `frozenReason` (`plan` \| `subscription` \| null) |
| PUT | `/loyalty` | takes `maxRedeemPointsPerOrder` (1–10,000,000 or null = no cap but the percent). With `LOYALTY_REQUIRE_PLAN_FEATURE` and `PLAN_FEATURE_ENFORCEMENT` on, `enabled: true` needs the plan's `loyalty` (403 `PLAN_FEATURE_REQUIRED`); saving it off passes on any plan |
| GET | `/loyalty/customers/:customerId`, `/store/:ws/account/loyalty` | add `frozen`; a frozen balance has `expiresAt: null`, and the shopper's `program` is null |
| GET | `/store/:ws/loyalty` | `program` adds `maxRedeemPointsPerOrder`; null while frozen |
| POST | `/store/:ws/checkout` | `loyaltyPoints` may also be refused 422 `LOYALTY_FROZEN`, and with `LOYALTY_GUARD_ENABLED` 422 `LOYALTY_UNAVAILABLE` (a blocked customer) or `LOYALTY_DEVICE_LIMIT` (the device spent another account's points in the last 24 hours), each on field `loyaltyPoints` |

Frozen (`loyalty/loyaltyAccess.js`): kept and shown, never earned, spent or
expired; inactivity restarts from the last frozen day
(`settings.loyalty.frozenSeenAt`, written by the daily job). An order locked
when delivered (`ORDERS_LOCK_ENABLED`) earns nothing.

### Console: a person's details and the store list — `/admin` (no flag)
Additive fields only, same permission as before (`workspaces.view`: creators and
admins; agents and merchants 403). No secret is ever returned (explicit
attribute lists).

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/users/:userId` | adds `phoneVerified` (from `phone_verified_at`) and `location` — `{ country, governorate, source: 'signup_visit', seenAt }` or null: the country and governorate on the marketing-site visits of the session the account signed up from (`site_visits`, Cloudflare's headers via `ANALYTICS_GEO_HEADERS`, the IP's region, approximate; the governorate only on visits recorded with `SITE_TRAFFIC_DETAILS_ENABLED`). No city is stored anywhere; nothing new is tracked |
| GET | `/admin/users/:userId`, `/admin/users` | each store in `workspaces` adds `createdAt` and `storeUrl` |
| GET | `/admin/workspaces` | each row adds `storeUrl`; `owner` (id, name, email) was already there |
| GET | `/admin/workspaces` | each row also adds `platformUrl`, `customDomain` and `customDomainCount` (below) |

`storeUrl` is the store's canonical address (`domains/primaryHost.js`): its
primary domain when verified, certificate issued and not suspended, else
`https://<slug>.<PLATFORM_ROOT_DOMAIN>`. Looked up for all the stores of a
response in one query (`storeOriginsOf`), so the number of queries does not
grow with the number of stores. `/admin/workspaces` is still one unpaginated
list, as before.

So the console can show both addresses of a store, each `/admin/workspaces` row
also has (`domains/storeDomains.js`, one more query for all the stores):

- `platformUrl` — always `https://<slug>.<PLATFORM_ROOT_DOMAIN>`, whatever
  domain the store has.
- `customDomain` — null without one, else `{ hostname, status, sslStatus,
  primary, suspended, state }` for the store's primary domain, else its
  healthiest, else its newest. `state` is `connected` (verified, certificate
  issued, not suspended: the same rule as `storeUrl`, without needing
  primary), `problem` (verification failed, certificate `failed` or `moved`,
  or suspended) or `pending` (anything else). No verification token or
  provider reference.
- `customDomainCount` — how many domains the store has, in any state.

### Device notifications (Web Push) — `/me/push` (`PUSH_ENABLED` + VAPID)
The signed-in account's own browsers, in no store (`authenticate` only). On
only while `PUSH_ENABLED` is exactly `true` and `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` make a usable pair
(`notifications/push/pushConfig.js`). Off, every path below answers 404 like an
unknown one, the notification settings return `channels` without `push`, and
neither a refresh nor a sign-out touches `push_subscriptions` — as before.

| Method | Path | Notes |
|---|---|---|
| GET | `/me/push/config` | `{ enabled: true, publicKey }` |
| PUT | `/me/push/subscriptions` | `{ app: dashboard\|console, subscription: { endpoint, expirationTime, keys: { p256dh, auth } }, locale: ar\|en }`. Upsert by the endpoint's SHA-256; bound to the request's session. The endpoint must be a push service (fcm.googleapis.com, updates.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com, HTTPS, default port), else 422 `PUSH_ENDPOINT_NOT_ALLOWED`. `console` needs a console account (403). Another account's browser passes to this one. Over `PUSH_MAX_DEVICES_PER_USER` (10) per app, the least recently seen goes |
| GET | `/me/push/subscriptions` | my devices, `?app=`; never the endpoint or keys; `current` = this session's |
| PATCH | `/me/push/subscriptions/:id` | `{ enabled }`; switched on again, its failures reset |
| DELETE | `/me/push/subscriptions/:id` | mine only (404 otherwise) |
| POST | `/me/push/test` | `{ id? }`: that device of mine, or every device of this session. 5 a minute per account. 404 `PUSH_NO_DEVICE`, 409 `PUSH_DEVICE_DISABLED`. Answers `{ sent, results: [{ id, outcome }] }` |

- **Sessions:** a refresh moves the device to the new session in its own
  transaction; a session that ends (sign-out, sign out everywhere, the other
  devices after a password or second-step change, a replayed refresh token, a
  suspension) deletes its devices in the transaction that ends it (hooks on
  `Session`, `pushSessions.js`). Before each send and once a day the chain is
  followed like the session gate's: an ended or expired one deletes the device.
- **Payload:** `{ v, type, title, body, url, tag, count }` only, the text from
  `pushPayload.TEXTS` filled with the params each type lists; nothing about a
  customer, never the bell's own title/body/data.
- **Answers:** 404/410 delete the device, 429 is a retry (not a failure),
  other 4xx and 5xx count; 5 in a row switch it off.
- **Daily** (`push.cleanup`, notifications/jobs.js): devices of ended sessions
  and devices not seen for 60 days are removed. Nothing while off.
- **Migration 724** `push_subscriptions`. **Environment:** `PUSH_ENABLED`,
  `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (secret), `VAPID_SUBJECT`,
  `PUSH_MAX_DEVICES_PER_USER`. The pair: `npx web-push generate-vapid-keys`,
  once, in a terminal.

#### The merchant's notifications on their devices (`PUSH_ENABLED`)
`merchantNotificationService.create()` records a device notification for each
teammate with the type's permission, its `push` channel on, and a dashboard
device (`push/pushDigest.js`). Off: nothing of it, and the bell is as before.

- **Push on by default:** `order.new`, `order.paid`, `whatsapp.message`,
  `order.suspicious` and `integration.failed`. Every other type is off until
  the teammate turns it on. A choice saved before is kept.
- **New types** exist only while push is on: none is created, and the settings
  do not list them, while it is off.
  - `order.paid`: an order paid online or by a transfer whose proof was
    approved (`paymentMethod` other than `cod`), from the `order.paid` event.
    A cash-on-delivery settlement is not told.
  - `lost_order.new`: from the `lost_order.created` event. Push is off by default.
  - `whatsapp.message`: push only, never a bell row. Preferences answer
    `only: ['push']` for it.
- **Gathered:** the first event of a kind opens a `push_digests` row and
  queues `notifications/push.flush` for the window's end. The ones that follow
  only count. The windows are 20 s for orders, 5 min per WhatsApp
  conversation, 1 h for lost orders, and 20 s for the rest.
- **What is sent:** one notification. For a single event it carries the order's
  number and amount (read at the send). For more it says "5 new orders" and
  opens the list. The title is the store's name, and the link carries
  `?workspace=<id>`. The texts are in `pushPayload.TEXTS`, in Arabic and English,
  and never include a customer's name, phone, address or message, a locked
  order's included.
- **The same thing once:** a notification's dedupe key reaches a person's
  devices once (`push_sent_keys`), whether or not the bell kept a row for it.
  - A product running low: once per product and (UTC) day, whichever of its
    variants. The bell stays one row per variant and day.
  - A failed connection or a low wallet: once a day, the day being in their key.
  - An order: once.
  - Sent keys are forgotten after 3 days (`push.forget_sent_keys`, daily).
- **At the send:** the teammate's membership, permission and channel are
  checked again. A 429 or 5xx is tried again (`push.resend`, three times at
  most). A device that is gone is removed.
- **Never in the way:** a failure never fails the notification, the order or
  the payment. A lost send is caught by `push.flush_overdue` every 5 minutes.
- **Migration 728** `push_digests` and `push_sent_keys`.

### Reviews: from anyone, published by the merchant — `/reviews`, `/store/:ws/...`
- **Rule:** anyone may send stars (1–5, required) with a name, text and up to
  4 photos (`POST /store/:ws/products/:productId/reviews`,
  `POST /store/:ws/store-reviews`; closed unless
  `REVIEWS_PUBLIC_SUBMISSION_ENABLED`). Every review waits (`pending`); the
  stars a shopper sees count only published reviews linked to a delivered
  order of the store (`reviews/reviewRating.js`). One review per phone and per
  device for the same product, or for the store (409 `ALREADY_REVIEWED`).
- **Linking:** `orderToken` (the order's signed token, now in the review
  request message's `{{review_link}}` as `?review=`) links that order;
  otherwise the phone's customer's best order (delivered first).
- **Staff (products.manage):** `GET /reviews` (+ `kind`, `source`,
  `productId`, `limit`, `offset`; each row with `purchase.state`
  delivered|ordered|cancelled|returned|none, `counted`, the customer's
  contact for customers.view only, masked by the orders lock), `GET
  /reviews/summary` (counts by status), `PATCH /reviews/:id` `{ action:
  approve | approve_stars | hide | reject }`, `DELETE /reviews/:id` (any
  review), `POST /reviews` (hand-added or `externalSource` → from another
  site), `PATCH /reviews/:id/content` (merchant-added only).
- **Public:** `GET /store/:ws/store-reviews` (`rating`, `reviews`,
  `externalReviews`), `GET /store/:ws/review-photos/:uploadId` (only while a
  published review shows it), `store.reviews = { open, storeRating }` on
  `GET /store/:ws`, `externalReviews` on the public product.
- **Notification:** `review.new` (bell, push text).
- **Migrations 729** (kind, show_text, phone, device, IP, photo uploads) and
  **731** (external source, label, link, date).

### Coupon controls — `/discounts`
- **Migration 730:** `audience` (any|new|existing), `customer_phones`,
  `vip_tier_ids`, `schedule` (Cairo days and minutes), `max_discount_amount`,
  `min_quantity`, `excluded_product_ids`, `applies_to_shipping`,
  `applies_to_discounted`, `combines_with_offers`, `strict_customer_limit`.
  Every default is the old behaviour.
- **Checked on the server only** (`discounts/discountRules.js`), codes and
  automatic discounts alike, with one refusal code per reason (see
  `COUPON_REFUSALS` in the api-client). The per-customer limit and the
  first-order rule are checked again under the coupon's row lock in
  `redeem`. An order keeps the coupon's rules in its `discountsSnapshot`
  (`rules`, plus `shippingAmount` for the delivery-fee part), so editing a
  coupon never reprices an old order.
- **Report:** `GET /discounts/:id/report` and `/discounts/:id/report.csv`.
- One coupon per order: a typed code replaces the automatic discount (as
  before); `stackable` is still unused.

### Combos — `/combos` (PRODUCT_COMBOS_ENABLED, off by default)
- **Migration 733:** `product_combos`, `product_combo_items`; `cart_items.combo_id/combo_selection`;
  `order_items.combo_id/combo_key/combo_name_snapshot`.
- **Staff** (products.view / products.manage): `GET|POST /combos`, `POST /combos/preview`,
  `GET|PATCH|DELETE /combos/:id` (DELETE archives). Pricing `fixed_price | percent_off | amount_off`.
- **Storefront:** `product.combos` on the public product, `GET /store/:ws/combos?productId=`,
  a cart line `{ comboId, comboSelection }`, a Buy Now `item` the same way.
- **Order:** one ordinary line per product sharing `combo_key`; the saving spread over their
  `line_discount_amount` and listed as `{ kind: 'combo' }` in `discountsSnapshot`. Editing the
  items of an order holding a combo answers 409 `ORDER_HAS_COMBO`.

### Cart rewards — `/cart-rewards` (CART_REWARDS_ENABLED, off by default)
- **Migration 747:** `cart_reward_settings` (one row per store: `enabled`,
  `allow_coupon_stacking`, `tiers`, `trust_items`). Nothing is added to `orders`.
- **Staff** (discounts.manage): `GET|PUT /cart-rewards`. A tier is
  `{ thresholdAmount, type: percent | fixed | free_shipping, value, label: { ar, en } | null }`
  (max 6; percent 1–100; thresholds rising within each kind, discounts and free
  shipping apart); trust lines `{ text: { ar, en }, enabled }` (max 4).
- **Storefront:** `GET /store/:ws/cart-rewards` (tiers with their names, trust lines
  switched on; `null` while not in force). `POST /store/:ws/shipping-quote` adds
  `rewards` (progress, the reward applied, the code or automatic discount against it,
  notes, what the shopper saves) and takes optional `discountCode`, `deliveryMethod`,
  `deliveryZoneId`, `shippingOption`. A free-shipping reward makes the quote's
  `amount`/`options` the free ones.
- **Order:** priced by the server only (`cartRewards/cartRewardCheckout.price`, shared
  with the quote): the single best of the highest discount tier, a free-shipping tier
  (worth the fee) and the code / automatic discount, unless the store combines them
  (the code then on the subtotal after the reward). Kept as `{ kind: 'cart_reward' }`
  in `discountsSnapshot`; its discount is in `discountAmount`, a code's redemption
  keeps only the code's part. Not given to staff, funnel or add-on orders, nor to an
  order in a currency other than the store's. An items edit keeps the reward as given.
- **Plan feature** `cart_rewards` (offered only while the flag is on), refused like
  the four below with `GROWTH_REQUIRE_PLAN_FEATURE`.

### Orders and products reports — `/analytics/reports/{orders,products}-overview` (STORE_FEATURES `order_product_reports`)
- Mounted with the other reports (analytics.view); 404 FEATURE_UNAVAILABLE until
  `STORE_FEATURES` names `order_product_reports`. Aggregated in SQL
  (`analytics/orderProductReports.js`); no new index (orders `(workspace_id,
  created_at)`, `shipments(order_id)`, `order_items(order_id|product_id)` exist).
- The orders are the Orders page's for those dates: archived and test orders left
  out, each under its `orderStage` stage, so `byStatus` equals `GET /orders/pipeline`.
- `GET /orders-overview?from&to&compare&unit` → KPIs (orders, revenue,
  averageOrderValue, cancellationRate, returnRate, deliveryRate) with the previous
  period, the trend, and breakdowns by status, governorate, payment method, courier.
- `GET /orders-overview/orders?…&status&governorate&paymentMethod&carrier&cursor` —
  the orders behind the numbers (`''` = none); the customer's name only for a
  teammate with orders.view and only on an order not locked. `GET
  /orders-overview/export` the same as CSV (≤ 10,000 rows).
- `GET /products-overview` → top by revenue and units, lowest sellers, products with
  no sales, low / out of stock, and every product's units, revenue, share, orders,
  returned units and stock. `GET /products-overview/:productId/trend`, `GET
  /products-overview/export` (CSV).

### The Analytics board — `/analytics/reports/{board,explore,list,pins,board-layout,board-look,annotations,targets}` (migrations 757–759)
- Mounted with the other reports (analytics.view), no flag. Migration 757 adds
  `memberships.analytics_board` and `workspaces.analytics_targets`; both nullable,
  null = the default board / no targets.
- **Comparing, on every report that compares:** `compare=year_weekday` (52 weeks
  earlier, a Friday against a Friday) and `compare=custom&compareFrom&compareTo`
  (`compareTo` exclusive) beside `previous`, `year` and `none`.
- **Total and net sales** (`/sales`, `/board`, `/explore`, `/analytics/overview`, the live
  view): total sales counts every order placed, the cancelled ones too, and so does each
  split of it; average order value is total sales ÷ orders. `cancelledSales`,
  `returnedSales` (returned or not delivered) and `refunds` (on the orders that were kept)
  are what is taken off it to leave `netSales`, which the series and the explorer's order
  rows carry too. Top products, customers and the profit report still count live orders.
- `GET /sales` also answers the KPIs `taxes`, `ordersFulfilled` and `otherCharges`
  (what total sales holds that no other line explains), and `grossSales`,
  `ordersFulfilled` and `returningCustomerRate` in each point of the series.
- `/board`, `/explore`, `/list`, `/pins`, `/board-layout` and `/targets` answer 404
  `FEATURE_UNAVAILABLE` unless `STORE_FEATURES` names `analytics_board`.
- `GET /board?from&to&compare…` — the cards `/sales` does not answer: visits by
  device, place, landing page, referrer and social network; orders by channel,
  product and governorate; the monthly cohorts; sell-through of counted stock.
- `GET /explore?by=&limit=` (≤ 200) — one split with all its numbers and the
  comparison's. Of a visit: device, location, landing, referrer, source, social (its
  orders and sales are the visits' own). Of an order: channel, governorate, payment,
  carrier, stage, product.
- `GET /list/:name?from&to` — a report that is a list of its own (board/listReports.js):
  `{ report: { name, now, range, unit, currency, columns: [{ key, type }], rows, totals, limit } }`,
  at most 500 rows; `totals` is the whole period of a report over time, null otherwise. The column types say how to read a value; `now: true` is a balance
  of today, whatever the dates. Those that name customers need customers.view, orders
  orders.view, costs and payments financial_reports.view (403 without it).
- `GET|PUT /pins` — the reports the caller pinned (`{ pins: [ids] }`, ≤ 30, migration 758
  `memberships.analytics_pins`). The ids are the dashboard's own.
- `GET|PUT|DELETE /board-layout` — the caller's own cards in order (`{ cards, sizes?, sections? }`,
  ≤ 100, 422 for an unknown id or a repeat); DELETE goes back to the default. Beside the
  catalogue's ids a card may be `report:<number>:<split>`, `list:<name>` or `section:<id>`,
  a heading over the cards after it. `sizes` is `{ id: small|wide|full }`, `sections` `{ id: name }`
  (≤ 12); left out, what is stored stays. Migration 759 `memberships.analytics_board_look`.
- `PUT /board-look` — `{ money?: { currency, rate } | null, insights?: boolean }`: the currency the
  caller reads the board in (`rate`: the store's currency per unit of it, their own) and
  whether the insights are up. The reports still answer in the store's currency.
- `GET /annotations?from&to` — `{ categories, annotations, events }`: the notes that touch the
  dates, and what the audit log says the store did, by day and kind, as counts. `POST`,
  `PUT /:id` and `DELETE /:id` need analytics.view only and are audited (table
  `analytics_annotations`, ≤ 500 a store; days are the store's own).
- `GET /targets` — the month so far against each monthly target (total sales,
  delivered sales, orders, sessions). `PUT` needs workspace.manage and is audited; a
  metric left out keeps its target, null takes it away.
- **Migration 760:** `page_speed_samples` and `store_searches`. Two names in the
  storefront's events batch are kept there and are never events: `page_speed`
  (`data: { lcp, inp, cls }`, milliseconds and a shift score) and
  `search_results` (`data: { query, results }`). The storefront sends them with
  `NEXT_PUBLIC_STORE_MEASURES_ENABLED=true`; deploy the API first, an older one
  would store them as events.
- `GET /workspaces/:id/analytics/live` (and each pushed snapshot) also answers in
  `live`: `places` (today's visits and orders by country and, inside Egypt, by
  governorate code; `now` is the last five minutes, `before`
  yesterday's visits up to this hour), `steps` (visits of the last
  ten minutes, each at the furthest step it reached), `customers` (`{ new,
  returning }` who ordered today) and `products` (today's five best sellers).
- `GET /workspaces/:id/analytics/live/count` — who is on the store now, for Home:
  `{ activeVisitors, places: [{ country, governorate, visitors }] }`, sessions seen
  in the last five minutes. One query; needs analytics.view and no plan feature.

### Payment disputes — `/payment-disputes` (STORE_FEATURES `payment_disputes`, migration 762)
- Chargebacks on online payments, as the merchant records them from the gateway's
  dashboard: none of Paymob, Kashier or Fawaterak sends a dispute in its webhooks,
  so nothing records one by itself. 404 `FEATURE_UNAVAILABLE` while the feature is off.
- Table `payment_disputes`: order, payment (null when the order has no online payment),
  `providerCode`, `amount` (minor units, the order's currency), `reason`
  (`fraudulent|not_received|not_as_described|duplicate|other`), `status`
  (`needs_response|under_review|won|lost|accepted`), `openedAt`, `respondBy` (a date),
  `closedAt` (set while won, lost or accepted), `note`, `recordedBy`, `statusHistory`
  (`[{ status, at, userId }]`).
- `GET /?status&from&to&orderId&before&limit` (orders.view) — `{ disputes, nextBefore }`, newest
  opened first, ≤ 100 a page; `status=open` is needs_response and under_review together,
  `from`/`to` bound the day it was opened. `GET /:id` — `{ dispute }`.
- `POST /` (refunds.manage) — `{ orderId, amount, reason, paymentId?, providerCode?, openedAt?,
  respondBy?, note? }`. Without `paymentId` the order's last gateway payment that took money
  is used; `providerCode` is read only when the order has none (422 otherwise). The amount
  is at most what that payment (or the order) paid. 409 `DISPUTE_ALREADY_OPEN` while the
  order has an open one. Starts at `needs_response`.
- `PATCH /:id` (refunds.manage) — `{ status?, note?, respondBy? }`. Won, lost or accepted sets
  `closedAt`; back to an open status clears it.
- The order's timeline gets `order.dispute_opened`, `order.dispute_won|lost|accepted` and
  `order.dispute_reopened` (audit, entity Order); any other change is `payment_dispute.update`.
- Analytics: `GET /analytics/reports/list/disputes_over_time` (opened, disputed amount, won, lost
  and the amount lost, each on its own day) and `/list/disputes_by_reason`
  (financial_reports.view). `GET /analytics/reports/board` answers `disputes: { open, openAmount,
  opened, disputedAmount, paidOnline, disputeRate, previous }` while the feature is on, else
  null; the board card id is `payment_disputes`.

### The store's exchange rates — `/exchange-rates` (STORE_FEATURES `report_currencies`, migration 761)
- Table `store_exchange_rates`: one rate a currency, how many units of the store's
  currency one unit of it is worth, written by the merchant (nothing is fetched), with
  who wrote it and when. The currency the store had then is kept on the row: after
  the store changes its currency the row is not listed, so no report divides by it.
  No order holds a rate; the reports still answer in the store's currency.
- 404 `FEATURE_UNAVAILABLE` unless `STORE_FEATURES` names `report_currencies`.
- `GET /` — `{ base, rates: [{ currency, rate, setAt, setBy: { id, name } | null }] }`, by code.
  analytics.view or workspace.manage.
- `PUT /:currency` — `{ rate }` (0.000001–1000000, six decimals); 201 new, 200 written over.
  workspace.manage, audited `exchange_rate.set` with before and after. 422 for the
  store's own currency, a code ISO 4217 does not know, or one not counted in
  hundredths (JPY, KWD: every report counts in hundredths); at most 50 a store.
- `DELETE /:currency` — 204, 404 when there is none. workspace.manage, audited
  `exchange_rate.remove`. A report read in it goes back to the store's currency.
### Email campaigns — `/email-campaigns` (EMAIL_CAMPAIGNS_ENABLED, off by default)
- **Migration 748:** `email_campaigns`, `email_campaign_recipients` (UNIQUE
  `(campaign_id, email)`), `plans.max_campaign_emails_per_month` (null = unlimited;
  existing plans 0).
- **Staff** (discounts.manage; plan key `email_campaigns` with
  `GROWTH_REQUIRE_PLAN_FEATURE`): `GET /overview`, `GET /products`, `POST /audience`,
  `POST /preview`, `POST /test`, `GET|POST /`, `GET|PATCH|DELETE /:id`, `POST
  /:id/{send,schedule,unschedule,cancel}`, `GET /:id/recipients`.
- **Audience:** customers with `marketing_consent`, an address, not opted out (email
  or WhatsApp STOP), suppressed, blocked, blacklisted or locked; all, a saved segment,
  RFM groups (with `rfm`) or orders / spend rules.
- **Quota:** the plan's emails per Cairo month, checked whole when sending starts
  (422 `EMAIL_QUOTA_EXCEEDED`); `EMAIL_CAMPAIGNS_STORE_DAILY_CAP` a Cairo day per store.
- **Sending:** the `notifications` queue (`email_campaigns.send_batch`) and a minute
  tick (`email_campaigns.tick`); see `emailCampaigns/campaignSender.js` for retries and
  the never-twice rules. `List-Unsubscribe` + `List-Unsubscribe-Post` on every email.
- **Public:** `POST /api/v1/email-campaigns/unsubscribe?t=` (one-click), `GET` the same
  redirects to the store's `/unsubscribe` page; `POST /store/:ws/marketing/unsubscribe`
  also takes campaign tokens (`c1.`).
- **Reports:** the Brevo webhook (`/webhooks/email/brevo`, `BREVO_WEBHOOK_TOKEN`) also
  applies delivered / bounce / spam / opened / click events to campaign emails; it
  answers while either `DELIVERY_STATUS_ENABLED` or `EMAIL_CAMPAIGNS_ENABLED` is on.
- **Checkout:** `marketingConsent: true` gives the order's customer consent.

### Email signup placement and campaign limits (EMAIL_CAMPAIGNS_ENABLED, migration 749)
- **Settings:** `workspaces.settings.email_signup` — `checkout` (on by default),
  `quickOrder`, `cart` (`{ enabled, preTicked }`), `footer` (`{ enabled }`), `popup`
  (`{ enabled, trigger: delay | exit_intent, delaySeconds 3–120 }`), `text.{ar,en}`
  (`label`, `privacy`, `incentive`; null = the storefront's default). Staff `GET|PUT
  /email-campaigns/signup` (same gate as the campaigns) answers `{ settings, stats:
  { subscribers, bySource }, checkoutEmailField }`. A save is audited on the
  Workspace, so the storefront cache and the edge copies are dropped.
- **Storefront:** `GET /store/:ws` → `emailSignup` (each place on, null for one off;
  null altogether while off or without the plan key). `POST /store/:ws/email-signup`
  `{ email, source: footer | popup, website }` answers `{ ok: true }` for any valid
  address (honeypot included); 404 for a place off. Limited per IP and per store.
- **Consent:** one writer (`emailCampaigns/consent.js`). A known address updates the
  store's customers; an unknown one becomes an `email_subscribers` row (no phone
  needed), reached by "everyone subscribed" campaigns until a customer has the
  address. The source goes to `customers.marketing_consent_source` /
  `email_subscribers.source`. Checkout: `marketingConsentSource` (`checkout` |
  `quick_order` | `cart`, default `checkout`), honoured only while that place is on.
- **Limits:** `plans.max_campaigns_per_month` and `plans.max_recipients_per_campaign`
  (null = unlimited; existing plans null). 422 `CAMPAIGN_LIMIT_REACHED` (details: max,
  used, resetsAt) and `AUDIENCE_TOO_LARGE` (details: audienceSize, max) on send and
  schedule; a scheduled campaign failing either at its start gets `campaign_limit` /
  `audience_too_large`. `GET /overview` → `quota.campaigns` and
  `quota.recipientsPerCampaign`. The console plan body takes both fields.

### Cart sheet behaviour (every store, no flag, no plan key)
- **Settings:** `workspaces.settings.cart_sheet`, sent whole through `PATCH
  /workspaces/:ws` (`website.edit`, like the other store settings; `null` = the
  defaults): `enabled` (false = no sheet, the cart is a page), `openOn.{addToCart
  (true), cartIcon (true), quickOrder (false)}`, `presentation` (`auto` |
  `bottom_sheet` | `side_drawer` | `popup`, default `auto`), `speed` (`fast` |
  `normal` | `none`, default `fast`). Unknown values 422; unknown keys dropped.
  Audited as `workspace.update` on the Workspace, so the storefront cache and the
  edge copies are dropped.
- **Trust lines** (the lines under the checkout button) live here now:
  `cart_sheet.trustItems`, up to 4 `{ text: { ar, en }, enabled }` (80 chars, text
  in one language at least). Until a store saves them here they are read from
  `cart_reward_settings.trust_items`, where the rewards page kept them (nothing is
  copied or deleted); once saved here (an empty list too) these win. `PUT
  /cart-rewards` takes `trustItems` as optional: left out, the old ones stay.
- **Staff:** `GET /workspaces/:ws/cart-sheet` (any member) → `{ cartSheet: { enabled,
  openOn, presentation, speed, trustItems (with `enabled`), trustItemsFrom:
  cart_sheet | cart_rewards } }`.
- **Storefront:** `GET /store/:ws` → `cartSheet` (the settings, defaults filled in,
  plus the trust lines switched on, whether or not the store gives rewards). Same
  for every shopper. `GET /store/:ws/cart-rewards` → `trustItems` is the same list.
- A cart rewards save (`CartRewardSettings`) now drops the store's cache too.

### Cart rewards: the discount and free shipping together (migration 754)
- `cart_reward_settings.allow_free_shipping_stacking` BOOLEAN NOT NULL DEFAULT false.
  Off, a cart past both gets whichever saves more, as before. On, it gets both, and a
  code is weighed against the two as one (next to a free-shipping code that stacks,
  only the discount is kept).
- `PUT /cart-rewards` takes `allowFreeShippingStacking` (left out = kept); `GET` answers it.
- `POST /store/:ws/shipping-quote` → `rewards.appliedShipping`: the free shipping given
  beside the discount in `rewards.applied`, the same shape, or `null`; `savedAmount`
  counts both. The order keeps a `cart_reward` entry for each in `discountsSnapshot`.
- `GET /store/:ws/cart-rewards` and `GET /store/:ws/products/:id/test` take the store's
  slug as well as its id (they refused the slug with 422, so a store on its own address
  drew no rewards bar in the cart).

### Cart rewards: the discount beside a bundle (migration 756)
- `cart_reward_settings.allow_bundle_stacking` BOOLEAN NOT NULL DEFAULT true (as before).
  Off, a discount reward is taken only off the lines no bundle or combo made cheaper.
  The thresholds still count the whole subtotal, and free shipping is given either way.
- `PUT /cart-rewards` takes `allowBundleStacking` (left out = kept); `GET` answers it.
- `rewards.notes` may hold `offer_over_reward`: a discount was reached, but everything
  in the cart is on such an offer.

### Renaming an option
- `POST /products/:id/options/rename { option, name?, values?: { old: new } }` →
  `{ product }`: changed on the product and on every variant together. 409 `OPTION_TAKEN`
  when two would end up the same. Past orders keep the words they were placed with; a
  storefront filter on the old name is chosen again in the catalog settings.

### The order of a product's variants
- `PUT /products/:id/variants/order { variantIds }` → `{ variantIds }` (migration 775): first
  to last; the ones left out follow in the order they had. The store opens on the first, and
  lists colours and sizes as the variants first name them. 422 `VARIANT_NOT_IN_PRODUCT` for a
  variant of another product. A product nobody ordered shows its variants oldest first.

### Products on an offer
- `GET /store/:id/products?onOffer=true`: only products on an active bundle or in an
  active combo. Each then carries `bundleSaving: { quantity, fullAmount, totalAmount } | null`,
  the most its bundle saves (minor units).

### Media library
- Each item has `thumbnailUrl` (migration 755): a 480px WebP, or the picture itself when
  it is an icon or a GIF; null until an older picture gets its copy.
- Imported products' pictures are copied into the library by a job after the import. For
  stores imported before: `node scripts/copy-product-images.js --workspace <uuid> [--apply]`.

### Order form
- `checkout_settings.address_feminine` (false): the storefront's Arabic speaks to a woman.

### Product addresses
- A product or collection named in Arabic gets its name in Latin letters as its slug
  ("ساعة" → `sa3a`) instead of `product`, `product-2`. Existing slugs stay.
- `PATCH /products/:id { slug }` writes the slug the same way; 409 `SLUG_TAKEN` when
  another product has it. The old address redirects, as before.

### Element styles
- `element.settings.style.*.buttonColor`: the words on a template band's buttons;
  `color` no longer reaches them.

### Facebook and Instagram videos
- `GET /workspaces/:ws/video-link?url=` (any member, 20 a minute per user): where a share
  link leads (`facebook.com/share/…`, `fb.watch`, `instagram.com/share/…`,
  `vm.tiktok.com`) → `{ video: { provider, url } }`, `url` being the player's address as
  `videoEmbed.js` writes it. 422 `VIDEO_LINK_UNREADABLE` when it leads to no video. Only
  those hosts are asked, every hop.
- `xs_reels.items[].video` takes those players' addresses beside a video file;
  `xs_video.image` is the cover before it plays.
- `product.media[]`: an entry with `mimeType: 'video/embed'` is a pasted video, `url` its
  player's address and `posterUrl` its cover (optional).

### Cart and quantity offers within the stock
- `POST /store/:ws/cart/items` and `PATCH /store/:ws/cart/items/:id`: 409
  `INSUFFICIENT_STOCK` when the cart would hold more of a variant than can be sold,
  counted in pieces over every line (offers and combos too), as the order reserves
  them. A variant that oversells, or a pre-order within its limit, is not held back;
  lowering a quantity always works. The message never says how many are left.
- `GET /store/:ws/products/:id`: `offers` and `bundle.tiers` leave out the quantities the
  product's stock can't fill (`bundle` is `null` when none is left); a sold-out product
  keeps them.
- `POST /store/:ws/shipping-quote`: `shortVariantIds`, the variants the quoted lines ask
  more of than can be sold, counted the same way. How many are left is not said.

### Categories in the sitemap, delivery in the setup guide, pictures that move
- `GET /store/:ws/sitemap`: a category is listed only when its listing shows a product (its
  own, or one of a category under it).
- `GET /workspaces/:ws/setup-guide`: `shipping` is done as well when delivery is priced in
  the shipping settings (governorates, a default price, a free-shipping amount, weight).
- `POST /workspaces/:ws/media`: a WebP that moves is stored as sent, less its EXIF and XMP;
  it was flattened to its first frame.

### Cart rewards bar look and icons (migration 750)
- `cart_reward_settings.bar_appearance` JSONB NULL: `{ mode: inherit | custom,
  custom: { shape: thin | thick | segmented, corners: rounded | square, fillColor,
  trackColor (#rrggbb or null = the theme's), marker: circle | rounded_square |
  none, markerSize: sm | md | lg, showAmounts, reachedPop, showMessage,
  messageAlign: start | center } | null }`. NULL = `inherit` (the bar as it was).
- `PUT /cart-rewards` takes `appearance` (left out = kept) and `tiers[].icon`
  (`gift | truck | percent | tag | star | heart | crown | bolt | check`, null = by
  kind). In `custom` mode the fill against the track must reach 3:1 (a fill left
  to the theme is the store's accent, `themeSettings.primaryColor` or #1f5d5b) (422
  `VALIDATION_ERROR`, detail on `appearance.custom.fillColor`/`trackColor` naming
  the pair and the ratio); not checked while `inherit`, whose custom values stay
  saved. `GET` also answers `appearance`, `tiers[].shownIcon` and `cartSpeed`.
- `GET /store/:ws/cart-rewards` → `appearance` (`{ mode: 'inherit' }` or the custom
  look) and `tiers[].icon`; the quote's `rewards.tiers[].icon` too.

### Story gallery page element — `story_gallery`
Up to 24 `{ src, title, description }` from the media library on any page
(the About page); plain text only; `title`/`description` are translated by
the page content translations.

### Plan features: reviews, about_gallery, combos, advanced_coupons (`GROWTH_REQUIRE_PLAN_FEATURE`, off)
Four catalogue keys the console turns on per plan (`combos` is offered only
while `PRODUCT_COMBOS_ENABLED` is on). Refused only while
`GROWTH_REQUIRE_PLAN_FEATURE` and `PLAN_FEATURE_ENFORCEMENT` are both on, for
a store whose plan and overrides lack the key (`billing/growthFeatures.js`):
`/reviews` and `/combos` answer 403 `PLAN_FEATURE_REQUIRED`; the storefront
shows no reviews, stars, review form or combos, and a review or a checkout
naming a combo gets 404; a page can't gain or change a `story_gallery` (403)
and the live pages leave it out; a coupon can't be created or changed with any
coupon control off its default (403), and `/discounts/:id/report` refuses.
Nothing stored is deleted. `GET /plan-features` adds `growthEnforced`. Add the
keys to the plans before turning the switch on: a key no plan lists is locked
for every store.

### Stock locations and transfers — `/stock-locations`, `/stock-transfers` (STORE_FEATURES `stock_locations`, migration 763)
Where the store's units are: a shop, a warehouse, a stall. 404 `FEATURE_UNAVAILABLE`
while off. Reads need inventory.view, changes inventory.manage; every change is audited.
- **The rule:** a variant's `stockOnHand` stays the store's total, and orders, checkout,
  reservations and returns work on it as before. Locations split it. Every store has one
  default location (made on first use, named "الرئيسي" or "Main" by the store's
  language) that holds what is not placed elsewhere: `default = stockOnHand − units at
  the other locations − units in transit`. Online orders draw from it. Units may leave
  the default only out of its free part (`default − reservedStock`), so no location takes
  a unit an order holds. A stock decrease (`inventoryService.adjustStock`, `commit`, the
  variant table's stock column) that would leave the default below zero is refused:
  409 `DEFAULT_LOCATION_SHORT` (details `{ variantId, needed, placedElsewhere }`).
- **Tables:** `stock_locations` (name, address, is_default, archived_at; one default a
  store), `location_stock` (location, variant, quantity ≥ 0; the default has no rows,
  it is the remainder), `stock_transfers` (from, to, status `draft → in_transit →
  received` or `cancelled`, `number` per store, note, created/sent/received/cancelled by
  and at) and `stock_transfer_items` (variant, `quantity_sent`, `quantity_received`,
  the product's name, SKU and options as they were).
- `GET /stock-locations?archived=true` → `{ locations: [{ id, name, address, isDefault,
  archivedAt, units, createdAt }], inTransit }`, the default first.
- `POST /stock-locations` `{ name, address? }` → 201 `{ location }`; `PATCH /:locationId`
  `{ name?, address? }` renames. 409 `LOCATION_NAME_TAKEN` for a name another open
  location has (case ignored).
- `POST /:locationId/archive` → `{ location }`. Only an empty location: 409
  `LOCATION_NOT_EMPTY` (details `{ units, openTransfers }`), `LOCATION_IS_DEFAULT`.
- `GET /:locationId/stock?q&limit&offset` → `{ location, items: [{ variantId, productId,
  productName, sku, optionValues, imageUrl, quantity, free }], total }`: what is there
  (`free` is what may leave now: the default's less what orders hold).
- `PUT /:locationId/stock/:variantId` `{ quantity }` → `{ variantId, locationId, quantity,
  defaultQuantity }`: sets the units there, moving the difference from or to the
  default. 409 `LOCATION_IS_DEFAULT` (the default is the remainder: change the total),
  `LOCATION_ARCHIVED`, `DEFAULT_LOCATION_SHORT` (details `{ variantId, needed, free }`).
- `GET /stock-locations/products/:productId` → `{ locations: [{ id, name, isDefault }],
  variants: [{ variantId, sku, optionValues, stockOnHand, reservedStock, inTransit,
  quantities: { [locationId]: units } }] }`, the default's remainder included.
- `GET /stock-transfers?status&limit&before` → `{ transfers, nextBefore }`. A transfer is
  `{ id, number, status, from: { id, name, isDefault }, to, note, lines, units: { sent,
  received, lost }, createdAt, sentAt, receivedAt, cancelledAt, createdBy, sentBy,
  receivedBy }` (people as `{ id, name }`).
- `POST /stock-transfers` `{ fromLocationId, toLocationId, note?, items: [{ variantId,
  quantity }] }` (1–500 lines, one per variant) → 201 `{ transfer }`, a draft.
  `GET /:transferId` adds `items: [{ id, variantId, productId, productName, sku,
  optionValues, quantity, quantityReceived, lost, freeAtSource }]` (`freeAtSource` on a
  draft only). `PATCH /:transferId` changes a draft (same fields, `items` replaces them).
- `POST /:transferId/send` takes the units out of the source (nothing is reserved):
  409 `INSUFFICIENT_STOCK_AT_LOCATION` (details `[{ variantId, requested, free }]`),
  `TRANSFER_NOT_DRAFT`, `LOCATION_ARCHIVED`. Row locks (transfer, then variants in id
  order) keep two sends from overdrawing a location.
- `POST /:transferId/receive` `{ items?: [{ itemId, quantityReceived }] }` puts what
  arrived into the destination; a line left out arrived in full. Sent but not received
  is `lost` on the line and on the transfer, and is taken off the store total
  (`adjustment` movement, `reference_type` `stock_transfer`): otherwise the default
  would gain units nobody has and the store would sell them. Sending and receiving
  never change the total. 409 `TRANSFER_NOT_IN_TRANSIT`.
- `POST /:transferId/cancel` → a draft only (409 `TRANSFER_NOT_DRAFT`).
- **Analytics list reports** (`/analytics/reports/list/:name`): `stock_by_location`
  (`now`, financial_reports.view: `location`, `kind` default | location | in_transit,
  units, value at the variants' cost, units without a cost) and `transfers_over_time`
  (transfers sent, units sent, received and lost, by when they were sent and received).

### The till — `/pos` (STORE_FEATURES `pos`, migration 764)
A sale rung up in the dashboard at one of the store's stock locations, paid in cash or on
the shop's own card machine (recorded only: no gateway, no payment row), handed over on the
spot. 404 `FEATURE_UNAVAILABLE` while off. Every route needs orders.manage, as "Create
order" does; a typed price or a typed discount also discounts.manage (403 otherwise).
- **A sale is an order** built by `orderService.createOrder` (prices, automatic discounts
  and codes, tax, invoice, the customer by phone): `source` `pos`, no shipping, then in the
  same transaction paid (`amountPaid` = total, financial state `paid`) and fulfilled
  (stage `delivered`). Its confirmation state stays `pending`, as an order paid online's
  does: it never enters the confirmation queue. `paymentMethod` is `cash` (new value, till
  only) or `card`. The order's invoice is the usual `GET /orders/:id/invoice.pdf`.
- **Stock:** the order reserves on the total as any order, then each line is committed at
  the location (`inventoryService.commitAtLocation`): off the location's `location_stock`
  and off the variant's total together; at the default location only out of the units no
  other order holds. Lock order location (FOR SHARE) → variants in id order → the
  location's rows. A till sells what is there: 409 `INSUFFICIENT_STOCK_AT_LOCATION`
  (details `[{ variantId, requested, free }]`), no overselling or pre-orders.
- **Columns (orders):** `pos_location_id`, `pos_user_id` (the member who rang it up),
  `pos_cash_received_amount` (cash handed over; change = it − total), partial indexes by
  store. No till session or shift: nothing needs one to be right yet.
- **Walk-in:** a sale without a phone goes on the store's one walk-in customer
  (`phone_normalized` `pos-walk-in`, "عميل المحل" / "Walk-in customer"), never messaged.
- `GET /pos/locations` → `{ locations: [{ id, name, address, isDefault }] }` (open ones,
  default first; works with `stock_locations` off: then only the default).
- `GET /pos/products?locationId&q&limit` → `{ location, products: [{ productId, name,
  imageUrl, variants: [{ variantId, sku, barcode, optionValues, priceAmount,
  compareAtAmount, currency, imageUrl, available }] }] }`: active products by name, SKU or
  barcode; `available` is what the till may sell there now.
- `POST /pos/sales/preview` (same body, payment optional) → `{ preview: { currency,
  subtotalAmount, discountAmount, taxAmount, totalAmount, items } }`: priced and counted
  in a transaction that is rolled back.
- `POST /pos/sales` (`Idempotency-Key` required; live store) `{ locationId, items:
  [{ variantId, quantity, unitPriceAmount? }] (1–200, one per variant), customer?: { phone,
  fullName? }, discountCode?, discountAmount?, paymentMethod: cash | card,
  cashReceivedAmount (cash), note? }` → 201 `{ sale: { orderId, orderNumber, createdAt,
  currency, subtotalAmount, discountAmount, taxAmount, totalAmount, paymentMethod,
  cashReceivedAmount, changeAmount, location, cashier, customer: { name, phone }, items } }`.
  422 `CASH_SHORT` (details `{ totalAmount, cashReceivedAmount }`), 409
  `LOCATION_ARCHIVED`, `INSUFFICIENT_STOCK`. A typed discount comes after every other, at
  most what the lines still cost (`discountsSnapshot` entry `{ kind: 'manual', amount }`).
- `GET /pos/sales/:orderId` → `{ sale }`, the receipt again.
- **Refunds and returns:** the order's own (`POST /orders/:id/refunds`): with no gateway
  payment the refund is recorded and the shop hands the money back. Returned units go back
  to the store total, so to the default location, not to the till's.
- **Analytics:** list reports `pos_sales_by_location` and `pos_sales_by_staff` (sales,
  orders, units, average sale; orders that still stand) and the board's `pos` figures
  (`{ sales, orders, units, averageSale, previous }`, null while off) for the `pos_sales`
  card. The channel splits already carry `pos` as the order's source; the orders list
  filters take `source=pos` and `paymentMethod=cash`.

### The numbers over the product list — `GET /catalog/products/summary`

`{ total, active, draft, archived, outOfStock }` for the list's search and
filters (the same query as `/products/count`), across every status: the tabs
pick the status, the numbers do not follow them. `total` is active plus draft;
`outOfStock` is active products with no variant that can still be sold. Two
queries; `catalog.view`. No migration.

### Sample products — `pageSettings.sample` and `DELETE /catalog/products/samples`

What a new store opens with. A product with `pageSettings.sample: true` shows in
the storefront like any other, but it is not for sale: adding it to a cart or
ordering it answers 422 `SAMPLE_PRODUCT`. It is left out of the product feeds
and the sitemap, and does not tick the setup guide's `product` step. A new name
or other pictures on `PATCH /catalog/products/:id` take the mark off; so does
`pageSettings.sample: false`. The product list, count, summary and bulk delete
take `?sample=true|false`. The DELETE removes every sample for good, with the
categories that held nothing else and were never edited: `{ deleted, kept,
collections }`, `kept` being samples an order or a funnel holds.
`products.manage`. No migration.

### The store look as a draft — `PATCH /websites/:websiteId` `{ lookDraft }` (migration 766)

`{ look, base }` or `null`: the store look the merchant is still editing and
what was live when they started, each `{ logoUrl, themeSettings }` as the
editor would save it. `GET /websites/:websiteId` returns it as
`website.lookDraft`; the list leaves it out and the storefront never reads it.
Up to 40,000 characters, opaque here: publishing sends the look through
`PATCH /workspaces/:id`, which checks it as before, then empties the draft. A
save of the draft alone writes no audit row. `website.edit`.

### A draft is not saved over a newer one — `draftVersion`, `lookDraftVersion`, `version`

The editor saves whole drafts by itself, so one open in two tabs, or while an
assistant edits the same page, put its old copy back over the newer one. Each
draft is read with its version, 16 hex characters of its content, and the save
gives back the one it was made over:

| Save | Version | Over a newer one |
|---|---|---|
| `PATCH /websites/:websiteId/pages/:pageId` `{ draftData }` | `page.draftVersion` | 409 `PAGE_CHANGED` |
| `PATCH /websites/:websiteId` `{ lookDraft }` | `website.lookDraftVersion` | 409 `LOOK_DRAFT_CHANGED` |
| `PUT /html-blocks/:blockId` `{ html, css }` | `block.version` | 409 `HTML_BLOCK_CHANGED` |

Optional: without it the save is not checked, as before. A page's name, menus
or a publish do not change its version, and saving what is stored already is
never refused. No migration.

What else is saved whole takes `version` in the body the same way, and answers
409 `CHANGED_ELSEWHERE` over a newer one:

| Save | Version |
|---|---|
| `PATCH /blog/posts/:id` | `post.version` |
| `PATCH /courses/:courseId` (its details; publishing it is not a newer version) | `course.version` |
| `PUT /courses/:courseId/outline` `{ modules }` | `course.outlineVersion` |
| `PATCH /saved-sections/:sectionId` `{ section }` | `savedSection.version` |
| `PATCH /experiments/:experimentId` `{ variants }` | `experiment.version` (on reads with the pages) |

### Any number of ad pixels — `POST /tracking-pixels/bulk`

`{ pixels: [{ platform, pixelId, label, … }] }`, up to 50, each as for
`POST /tracking-pixels`: one per ad account, with the merchant's name for it.
All are added or none; a 422 names the one that is wrong
(`pixels.1.pixelId`), an ID the store already has included. A store keeps up to
200 pixels (30 before), and a server event goes to five of them at a time. No
migration.

## Changes to existing files

Kept as small as possible — nothing was restyled or refactored.

| File | Change |
|---|---|
| `src/app.js` | requires and mounts for the routers above |
| `src/modules/orders/orderService.js` | `order.created` (automations, server pixels) and `order.cancelled` (automations) after commit |
| `src/modules/orders/shipmentLifecycle.js` | `order.shipped` / `order.out_for_delivery` / `order.delivered` automations when a shipment's status changes |
| `src/modules/cod/confirmationService.js` | `order.confirmed` / `order.rejected` automations after commit |
| `src/modules/storefront/storefrontService.js` | `getStorefront` also returns `tracking` |
| `src/modules/workspaces/workspaceService.js`, `workspaceValidation.js` | `tracking_pixels` in workspace settings |
| `src/modules/media/mediaService.js`, `mediaController.js` | GLB 3D models accepted (15MB ceiling, stored as uploaded) for the `product_3d` page element |
| `src/modules/catalog/catalogValidation.js`, `db/models/ProductVariant.js` | `lowStockThreshold` on variants |
| `src/modules/orders/orderService.js`, `orderItemsEdit.js`, `tax/taxService.js` | coupon rules: the shopper for for-whom rules, `onSale` on priced lines, frozen rules and the delivery-fee part in the snapshot |
| `src/modules/automations/automationContext.js` | `{{review_link}}` carries the order's signed token (`?review=`) |
| `src/modules/orders/orderService.js` | `createOrder` options `customer` (a customer already found, the till's walk-in) and `staffPricing` (typed unit prices, a typed discount); `inventoryService.commitAtLocation` |

## Dropped in favour of upstream's own implementation

Earlier versions of this branch carried these; upstream now has its own, so
ours were removed rather than merged: Bosta (→ `shipping/carriers`), Paymob
(→ `payments/gateways`), fraud rules (→ `modules/fraud`), abandoned checkouts
(→ `modules/checkoutSessions`), the shipping quote, orders list paging and
counts, web / funnel analytics, the media library list, merchant billing, the
platform-admin overview routes, and the billing webhook signature. The
confirmation call log and per-agent stats were removed with the call centre.

## Environment

```
INTEGRATIONS_ENCRYPTION_KEY=   # encrypts stored WhatsApp and server-pixel credentials; required in production
PUBLIC_API_URL=                # used to build the WhatsApp webhook URL shown in settings
META_GRAPH_API_VERSION=        # optional, defaults to v21.0
# fraud-hardening, all off unless set (see .env.example)
CHECKOUT_OTP_DELIVERY_GUARD_ENABLED=
COD_SWITCH_RECHECK_ENABLED=
VISITOR_GATE_ENABLED=
IPV6_PREFIX_RULES_ENABLED=
SMS_ALLOWED_COUNTRIES=
SMS_PLATFORM_DAILY_CAP=
SMS_STORE_DAILY_CAP=
VERIFY_PHONE_PER_IP_PER_DAY=
```

Without these keys the features report themselves as not connected. Nothing is
stubbed or faked.

## Tests

New suites: `settlements`, `automations`, `whatsapp`, `pixelEvents`,
`trackingPixels`, `merchantRecords`, `lowStockThreshold`, `immersiveBlocks`,
`nicheTemplates`.
