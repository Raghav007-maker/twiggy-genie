# Architecture

Twiggy Genie keeps every ordering rule and safety check in a single backend core ([src/lib/core/](./src/lib/core)). Neither the web UI nor the Genie chat agent touches the database directly with raw business logic; every client goes through typed boundaries into the same core module.

## System Diagram

```text
+---------------------------+        +----------------------------------+
| Web UI (Browser)          |        | External MCP Clients             |
| - Cart / Profile / Orders |        | (Claude Desktop / MCP Inspector) |
| - Genie Chat (/api/chat)  |        +----------------+-----------------+
+-----+---------------+-----+                         |
      |               |                               |
      | Cookie auth   | POST /api/chat                | HTTP + Bearer token
      v               v                               |
+------------+  +-----------------------------+       |
| REST API   |  | Genie Agent (Vercel AI SDK) |       |
| /api/*     |  | - Server confirmation gate  |       |
+-----+------+  | - Ephemeral 5-min token     |       |
      |         +-------------+---------------+       |
      |                       | HTTP + Bearer token   |
      |                       +-----------+-----------+
      |                                   |
      |                                   v
      |                     +---------------------------+
      |                     | Stateless MCP Server      |
      |                     | POST /mcp (8 typed tools) |
      |                     +-------------+-------------+
      |                                   |
      +-----------------+-----------------+
                        |
                        v
          +-----------------------------+
          | Shared Core Rules           |
          | src/lib/core/*              |
          | - Diet & allergen checks    |
          | - Monotonic cart caps       |
          | - Confirmation & cart locks |
          | - Order snapshots & ETA     |
          +-------------+---------------+
                        | Drizzle ORM (WebSocket Pool)
                        v
          +-----------------------------+
          | Neon Postgres               |
          +-----------------------------+
```

- **Genie to `/mcp`:** [src/app/api/chat/route.ts](./src/app/api/chat/route.ts) authenticates the browser session, mints a short-lived (5-minute) Bearer token in `api_tokens` (deleted in `onFinish`/`onError`/`onAbort`), and passes an MCP HTTP client ([src/lib/ai/genie.ts](./src/lib/ai/genie.ts)) into `streamText`.
- **Stateless `/mcp`:** [src/app/mcp/route.ts](./src/app/mcp/route.ts) validates the Bearer token against SHA-256 hashes in `api_tokens`, enforces non-revoked and unexpired status, and spins up a fresh MCP server ([src/lib/mcp/server.ts](./src/lib/mcp/server.ts)) scoped strictly to `userId`.
- **Prompt-injection boundary:** Restaurant descriptions are omitted from search/menu DTOs, MCP tool responses, and Zod output schemas so untrusted dataset text (such as `R007`) never reaches the model.

---

## Data Model

Schema definitions live in [src/lib/db/schema.ts](./src/lib/db/schema.ts), backed by `@neondatabase/serverless` WebSocket `Pool` in [src/lib/db/index.ts](./src/lib/db/index.ts) so interactive transactions work cleanly:

- **Auth & Users:** `user`, `session`, `account`, `verification` (Better Auth tables), plus `api_tokens` (SHA-256 `token_hash`, `revoked_at`, optional `expires_at` for ephemeral Genie tokens).
- **Profiles & Delivery:** `profiles` (`diet`, `allergens[]`, `budget`), `city_centroids` (6 seeded cities), `addresses` (partial unique index `addresses_user_default_uidx` ensures at most one `is_default = true` row per user), and `rate_limits` (fixed-window IP/user counters).
- **Catalogue:** `restaurants` (`city`, `cuisine`, `open_hours`, `is_open`, `lat`, `lng`, plus `description` never exposed to models) and `dishes` (`category`, `veg_type`, `jain_friendly`, `spice_level` `0..5`, `allergens[]`, `price`, `prep_minutes`).
- **Carts & Checkout State:**
  - `carts`: one row per user (`user_id` unique), storing `id`, `user_id`, `restaurant_id`, `version`, `excluded_allergens[]`, `max_total`, and `updated_at`. Limits persist if items are removed (`quantity: 0`), preventing an empty-then-re-add bypass, and reset only on `clearCart`, `placeOrder`, or after 30 minutes idle with an empty cart. The model can add allergens or lower `max_total`, never remove allergens or raise `max_total`.
  - `cart_items`: dishes and positive quantities tied to `carts`.
  - `confirmations`: 10-minute TTL tokens (`id`, `user_id`, `cart_id`, `cart_hash`, `cart_version`, `total`, `requires_high_value_confirm`, `high_value_step1_at`, `expires_at`, `consumed_at`, `created_at`). The selected delivery `address_id` is encoded in `cart_hash` rather than stored as a separate column, and profile-budget warnings are computed from `profiles.budget`.
- **Orders:** `orders` and `order_items` store immutable snapshots (`restaurant_name`, `delivery_address`, `dish_name`, `unit_price`, `total`, `eta_minutes`, `placed_at`, `cancelled_at`). Status progression (`PLACED` 0–20s, `ACCEPTED` 20–60s, `PREPARING` 60–120s, `OUT_FOR_DELIVERY` 120–180s, `DELIVERED` 180s+) and the 60-second cancellation cutoff are computed from timestamps.

---

## Confirmation Flow

```text
Turn 1 (e.g. "order paneer tikka")
  Client -> POST /api/chat
  Server expires any older unconsumed confirmations (non-confirmation turn)
  Genie calls search_restaurants -> add_to_cart -> preview_order (via /mcp)
  previewOrder() locks cart FOR UPDATE, validates diet/allergens/hours/budget,
    writes confirmation row (cart_hash, 10m TTL, created_at >= requestStartedAt)
  Genie stops and shows summary. (Even if Genie called place_order here,
    verifyGenieConfirmationGate() blocks it with USER_CONFIRMATION_REQUIRED.)

Turn 2 ("yes" or Confirm button)
  Client -> POST /api/chat
  Server checks classifyConfirmationIntent(latestUserText) === "confirm"
  If order > ₹2,000 and high_value_step1_at is NULL:
    recordPendingHighValueStep1() sets high_value_step1_at = requestStartedAt
    -> place_order is blocked with HIGH_VALUE_SECOND_CONFIRMATION_REQUIRED
  Otherwise (order <= ₹2,000, or Turn 3 second "yes" where high_value_step1_at < requestStartedAt):
    Genie calls place_order(confirmation_id, ...)
    placeOrder() locks cart row FOR UPDATE, verifies idempotency, ownership,
      cart_hash match, consumed_at IS NULL, expires_at > NOW(),
      explicit budgetConfirmed / highValueConfirmed === true,
      atomically marks confirmation consumed, inserts order snapshot, resets cart.
```

---

## Why the Confirmation ID Lives in Code

1. **Prompts are advisory; database transactions are enforceable.** An LLM can ignore a system instruction, hallucinate confirmation, or be pressured by a user saying *"just order, don't ask"*. Putting `confirmation_id`, `cart_hash`, `expires_at`, and `consumed_at` in Postgres means `place_order` physically rejects any order without an unexpired, single-use, exact-cart confirmation token.
2. **Server-verified turn separation prevents same-turn and stale-history spoofing.** [src/lib/core/orders.ts](./src/lib/core/orders.ts) (`verifyGenieConfirmationGate`) and [src/lib/ai/confirmation-guard.ts](./src/lib/ai/confirmation-guard.ts) check Postgres timestamps (`created_at < requestStartedAt` and `high_value_step1_at < requestStartedAt`) and accept only `user`/`assistant` messages, never trusting forged tool outputs or system roles from client chat history.
3. **Any cart mutation or non-confirmation turn invalidates old previews; unclear replies hold without placing.** Editing the cart changes `cart_hash` (causing `CART_CHANGED`). Unclear affirmative replies (e.g. `"yes, sounds good"`) keep the pending preview alive without placing the order and ask again, while unrelated messages, questions, negations, or modifications expire open previews immediately so a later *"yes"* to a follow-up question cannot place an earlier cart.
4. **Honest limit on `/mcp` directly:** When an external client (Claude Desktop or MCP Inspector) calls `/mcp` directly instead of going through `/api/chat`, `/mcp` only requires the `high_value_confirmed: true` flag for orders above ₹2,000 (whereas Genie requires two separate user confirmation turns recorded on the server). `confirmation_id` and that flag still prevent stale carts, expired tokens, and omitted budget/high-value flags, but human consent on `/mcp` directly depends on the external MCP client's own tool-approval UI.

---

## Trade-offs

| Choice | Alternative rejected | Why this trade-off |
|---|---|---|
| Single Next.js app (UI, REST, `/mcp`, chat) | Separate Express/FastAPI backend service | Avoids CORS setup and split deployments while guaranteeing REST and MCP import the exact same `src/lib/core/` module. The cost is tighter coupling to one runtime and deploy lifecycle. |
| Neon WebSocket `Pool` (`drizzle-orm/neon-serverless`) | `neon-http` driver | `neon-http` does not support interactive transactions or `FOR UPDATE` row locks. Using the WebSocket pool adds slightly heavier connection setup but lets cart edits, previews, and order placement stay race-free. |
| Timestamp-based order status (`PLACED` to `DELIVERED`) | Background queue or cron worker | Zero extra infrastructure and no stale workers if a free-tier container sleeps, plus exact 60-second cancel cutoffs. The trade-off is no push notification into chat (G3) without polling or streaming. |
| Stateless `/mcp` server per request | Stateful in-memory MCP sessions | Creating a fresh `McpServer` scoped to one authenticated `userId` prevents cross-user leaks and works cleanly on serverless functions. Slightly more per-request object setup, which is negligible next to database and LLM calls. |
| `ENFORCE_OPEN_HOURS=false` on the live deploy | Always enforce IST clock on live traffic | Prevents automated grading or demos run at 3 AM IST from hitting closed restaurants everywhere. `is_open: false` always blocks, and `18:00-02:00` IST hours are tested with fixed clocks in Vitest (`ENFORCE_OPEN_HOURS=true`). |
| Browser Web Speech API for voice input/output | Server-side STT/TTS API | Zero backend cost and no audio files sent to our server, and filling the input box lets the user verify the transcript before sending. Accuracy on Indian dish names is weaker because the browser API does not accept a custom menu dictionary. |
| Genie calls `/mcp` over real HTTP | Importing `src/lib/core/` directly in `/api/chat` | Adds a small HTTP hop and a 5-minute ephemeral token row, but proves Genie uses the exact same contract and auth boundary as any external MCP client. |
