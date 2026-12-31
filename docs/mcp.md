# AI assistants (MCP)

A merchant connects Claude, ChatGPT or any other assistant that speaks the
[Model Context Protocol](https://modelcontextprotocol.io) to their store. It
then adds products, edits the store's pages and look, reads the numbers, and
helps with discounts, shipping and reviews, through the same services the
dashboard uses. Code: `src/modules/mcp`.

## Turning it on

| Where | Setting |
| --- | --- |
| API | `MCP_ENABLED=true`, with `APP_URL` (the public https address of the API) and `FRONTEND_URL` (the dashboard) |
| Dashboard | `VITE_MCP_ENABLED=true`, after the API |

Needs migration 768. Off, every route answers 404. Assistants look for
`/.well-known/oauth-protected-resource/api/v1/mcp` and
`/.well-known/oauth-authorization-server` on the API's own address, so a proxy
in front of it has to let `/.well-known/` through.

## Connecting

The merchant copies the address in **Settings → Developers → AI assistants**
(`<APP_URL>/api/v1/mcp`) into the assistant and presses Connect. The assistant
finds the rest itself (OAuth 2.1, public client, PKCE S256):

1. `POST /api/v1/mcp/oauth/register`: name and return addresses. Nothing is
   stored; the client id is the registration, signed by us.
2. The dashboard's `/connect/assistant`: the merchant signs in, picks the store
   and what the assistant may do. Publishing and profit start off.
3. `POST /api/v1/mcp/oauth/token`: the one-time code (ten minutes, one use)
   becomes the key.

The key is an ordinary API key with the `mcp` scope. It acts as the teammate
who pressed Allow, is listed in Settings → Developers, and stops when it is
disconnected there, when that teammate leaves, or when the store is suspended.
Connecting takes `api_keys.manage` and the plan's `api_access`. A store has room
for 20 assistants. A key without `mcp` does not open `/mcp`.

## Access levels

For each part of the store the merchant picks a level: no access, read, or read
and change. The dashboard turns the levels into scopes (`lib/assistantAccess.ts`)
and offers only the scopes that `GET /workspaces/:id/mcp` returns, so either side
can be deployed first.

`PATCH /workspaces/:id/mcp/assistants/:keyId` with `{ scopes }` changes them later.
The key stays the same and the next call uses the new scopes. The assistant may
need a new conversation to see added tools. The route takes `api_keys.manage`,
works on assistants' keys only, and is logged as `api_key.update`.

## Tools

| Scope | Tools |
| --- | --- |
| any | `get_store` |
| `products:read` | `list_products`, `get_product` |
| `products:create` | `create_product` |
| `products:update` | `update_product`, `update_variant`, `add_to_collection` |
| `categories:read`, `categories:create` | `list_collections`, `create_collection` |
| `store:edit` | `get_page`, `list_block_types`, `update_page_block`, `add_page_section`, `move_page_section`, `remove_page_section`, `create_page`, `update_store_look` |
| `store:publish` | `publish_store` |
| `analytics:read` | `get_sales_summary`, `get_product_report`, `get_delivery_report`, `get_customer_report`, `get_ads_report`, `get_funnel_report`, `get_insights`, `get_live_visitors`; with the `analytics_board` store feature also `get_sales_breakdown`, `list_reports`, `get_report` |
| `profit:read` | `get_profit`, and the net profit, margin and profit reports of the tools above |
| `orders:read` | `list_orders`, `find_order`, `count_orders`, `get_lost_orders` |
| `discounts:read`, `discounts:write` | `list_discounts`; `create_discount`, `set_discount_active` |
| `shipping_areas:read`, `shipping_areas:write` | `get_shipping`; `set_shipping_prices` |
| `reviews:read`, `reviews:write` | `list_reviews`; `show_review` |

- Only the tools a connection may use are listed, by its scopes and its
  creator's role.
- Money is in the currency's main unit, dates are days in the store's time zone.
- Page and look edits are drafts until `publish_store`. Product changes on a
  product that is on sale are live at once, as in the dashboard.
- A new discount code is saved switched off unless `active` is true. Changes to
  shipping prices and reviews reach shoppers right away.
- Nothing deletes a product, an order or a page. Orders, lost
  orders and reviews come without the customer's name, phone or address, and
  reports that list customers are not offered.
- Every tool leaves out costs and profit without `profit:read`. Assistants
  connected before that scope existed need it switched on to see net profit.
- Every change is in the store's activity log under that teammate's name.

## Load

- 60 calls a minute per key (`apiKeys/apiKeyAuth`). Not counted per IP, since an
  assistant's servers call for every store from the same addresses; only failed
  calls are (`MCP_FAILURES_PER_IP`, 300 a window). OAuth calls: 60 a minute per IP.
- Lists are capped at 50 and reports are the dashboard's aggregated SQL, kept a
  minute per store. No session and no open stream, so any instance answers.

## Trying it locally

```bash
claude mcp add --transport http zimos http://localhost:4000/api/v1/mcp
```

claude.ai and ChatGPT call from their own servers, so they need a public address.
