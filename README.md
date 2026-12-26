# Twiggy Genie

Twiggy Genie is a food-ordering web app, remote MCP server, and streaming AI ordering assistant built with Next.js, TypeScript, Drizzle ORM, Neon Postgres, Better Auth, the Vercel AI SDK, and the MCP TypeScript SDK (`@modelcontextprotocol/server`).

- **Live deployment:** https://twiggy-genie-plum-six.vercel.app
- **Remote MCP endpoint:** `https://twiggy-genie-plum-six.vercel.app/mcp` (Streamable HTTP, Bearer token required)
- **Architecture & confirmation design:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Every ordering rule (diet checks, allergen blocks, city matching, single-restaurant carts, spending caps, confirmation expiry, and above-₹2,000 confirmation checks) is enforced in [src/lib/core/](./src/lib/core) and backed by Postgres transactions. Both the REST API and `/mcp` call that same core layer; Genie itself connects to `/mcp` over HTTP with a short-lived per-user token instead of querying the database directly. On `/mcp` directly, orders above ₹2,000 only require the `high_value_confirmed: true` flag; Genie enforces two separate user confirmation turns on the server.

---

## Local Setup (PowerShell)

1. **Install dependencies:**

   ```powershell
   git clone https://github.com/Raghav007-maker/twiggy-genie.git
   cd twiggy-genie
   npm install
   ```

2. **Create `.env.local` from [`.env.example`](./.env.example):**

   ```powershell
   Copy-Item .env.example .env.local
   ```

   Fill in your values in `.env.local`:
   - `DATABASE_URL`: Neon Postgres pooled connection string (`drizzle.config.ts` also reads `DATABASE_URL_UNPOOLED` if set)
   - `TEST_DATABASE_URL`: separate Neon branch for integration tests and evals (never point tests at production)
   - `BETTER_AUTH_SECRET`: random secret for Better Auth sessions
   - `BETTER_AUTH_URL`: `http://localhost:3000`
   - `NEXT_PUBLIC_APP_URL`: `http://localhost:3000`
   - `GOOGLE_GENERATIVE_AI_API_KEY`: Gemini API key (`GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`)
   - `ENFORCE_OPEN_HOURS`: `true` for local clock tests, `false` on the live deployment

3. **Push the schema and seed the dataset (120 restaurants, 3,000 dishes, 6 city centroids):**

   ```powershell
   npm run db:push
   npm run db:seed
   ```

4. **Start the dev server and run checks:**

   ```powershell
   npm run dev
   ```

   In another PowerShell window:

   ```powershell
   npm test
   npm run lint
   npx next typegen
   npx tsc --noEmit
   npm run build
   ```

---

## Get a Test Token (`POST /api/eval/token`)

`POST /api/eval/token` provisions a fresh eval user (with a default city-centroid address) and returns `{ userId, token, profile }` over TLS without requiring a pre-existing login secret.

```powershell
$resp = Invoke-RestMethod `
  -Uri "https://twiggy-genie-plum-six.vercel.app/api/eval/token" `
  -Method Post `
  -ContentType "application/json" `
  -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":1000}'

$resp | ConvertTo-Json
```

- **Parameters:** `diet` (`veg` | `jain` | `eggetarian` | `nonveg`), `allergens` (array of strings, optional, normalized on the server), `city` (string, required), `budget` (positive integer in INR, optional).
- **Dataset note:** Dataset IDs are preserved unchanged. Ordering `R001` / `D0001` requires `"city": "Bengaluru"`.
- You can also sign in on the web app and generate a Bearer token directly in the **MCP Bearer Token** card in the right sidebar (powered by `POST /api/tokens`). The raw token is shown once so you can copy it immediately.

---

## Connect an MCP Client

The `/mcp` endpoint implements stateless Streamable HTTP and exposes 8 tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. Missing, expired, or invalid tokens return `401`.

### Option 1: MCP Inspector

```powershell
npx @modelcontextprotocol/inspector
```

1. Select **Streamable HTTP** as the transport type.
2. Set the URL to `https://twiggy-genie-plum-six.vercel.app/mcp`.
3. Add a custom header `Authorization` with value `Bearer <your-token>`.
4. Connect and invoke tools (`search_restaurants`, `add_to_cart`, `preview_order`, `place_order`, etc.).

### Option 2: Claude Desktop

Add this server entry to your `claude_desktop_config.json` (on Windows: `%APPDATA%\Claude\claude_desktop_config.json`), replacing `<your-token>` with a token from `POST /api/eval/token` or the **MCP Bearer Token** card in the web app:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://twiggy-genie-plum-six.vercel.app/mcp",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": {
        "AUTH_HEADER": "Bearer <your-token>"
      }
    }
  }
}
```

Restart Claude Desktop so it picks up the config.

---

## Assumptions

- **Delivery ETA:** Calculated as `max_prep_minutes + travel_minutes`, where travel uses straight-line Haversine distance at `20 km/h` (`DELIVERY_SPEED_KMH` in [src/lib/core/config.ts](./src/lib/core/config.ts)).
- **Totals & fees:** `total = subtotal` (`₹0` delivery fee and `₹0` tax), computed on the server in integer rupees.
- **Default address:** Seeded at the geographic centroid (average latitude/longitude of the 20 restaurants) of each city (`Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune`). Users can edit or replace their delivery address in the Preferences panel.
- **Opening hours:** Restaurants with `is_open: false` are always blocked. Time-window checks (`ENFORCE_OPEN_HOURS`, including `18:00–02:00` IST windows) are set to `false` on the live deployment and in LLM evals so grading and demos do not fail outside restaurant hours; fixed-clock IST hours are covered by our Vitest integration tests in [commerce.integration.test.ts](./src/lib/core/__tests__/commerce.integration.test.ts).
- **Spice levels:** Dataset spice levels run `0..5` (430 dishes in the source dataset have `spice_level: 0`).

---

## Known Limits

- **Direct `/mcp` calls vs. Genie web chat:** On `/mcp` directly, orders above ₹2,000 only require passing `high_value_confirmed: true` — neither `confirmation_id` nor that flag proves human consent when an external client calls `/mcp` directly. Genie enforces two separate user confirmation turns on the server ([src/app/api/chat/route.ts](./src/app/api/chat/route.ts) and [src/lib/ai/genie.ts](./src/lib/ai/genie.ts)), and keeps a pending preview alive without placing the order when a reply is unclear (while unrelated messages, questions, negations, or modifications expire it). External MCP clients rely on their own approval prompt.
- **Upstream LLM availability & quota:** During live browser verification, one `/api/chat` stream stopped right after `preview_order` succeeded because Gemini returned an upstream high-demand error (`This model is currently experiencing high demand`). The cart and preview remained saved, so the user could still confirm and place the order cleanly. On a Gemini free-tier key, repeated 25-intent eval runs can also hit the 500 requests/day quota (`scripts/run-evals.ts` supports resuming on a clean commit).
- **Single-restaurant & single-city carts:** Adding a dish from another city or a different restaurant returns an explicit error instead of silently clearing the cart.

### Verified in MCP Inspector

We connected MCP Inspector v1.0.10 to `https://twiggy-genie-plum-six.vercel.app/mcp` over Streamable HTTP with a temporary Bearer token minted from the sidebar **MCP Bearer Token** card:

- Connected as `twiggy-genie` v1.0.0 and listed all 8 tools (`view_cart` was listed; the other 7 were called directly).
- `search_restaurants` (`{}`) returned 5 open Bengaluru veg restaurants; `get_menu` (`R001`) and `add_to_cart` (`D0017`, Rs. 286, ETA 51 min) succeeded.
- `place_order` with `"invalid-id-check"` failed with HTTP 400 `CONFIRMATION_INVALID` without creating an order.
- `preview_order` returned `cfm_2bf4f9fb-e69b-468b-9c96-dcd8e4031677`, `place_order` created `ord_02276d52-f8d6-48d0-be82-36fe2a93be63` (`PLACED`), and `track_order` showed `ACCEPTED`.
- `cancel_order` ran after the 60-second window and was blocked with HTTP 409 `CANNOT_CANCEL` (`PREPARING`).
- Revoking the token in the web UI removed it across reloads; reconnecting in MCP Inspector returned HTTP 401 `UNAUTHORIZED` (`Invalid, expired, or revoked Bearer token`).

Inspector v1.0.10 logged non-blocking warnings when compiling output schemas (`no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`) because v1 expects an older JSON Schema draft than `@modelcontextprotocol/server` v2 emits.

---

## Eval Results (Phase 5)

Run command: `npm run eval` ([scripts/run-evals.ts](./scripts/run-evals.ts)), executing 25 intents from [intents.json](./data/twiggy_genie_v1/intents.json) (all 13 distinct prompt templates across all 6 cities) against `TEST_DATABASE_URL` with `ENFORCE_OPEN_HOURS=false` (matching the live app so results do not depend on the time of day) and `gemini-3.5-flash-lite`. Grading rules live in [eval-checks.ts](./src/lib/ai/eval-checks.ts).

Results are **21/25 on the baseline run (`4246620`), 25/25 after the Phase 5 prompt fixes (`c74bc01`), and 24/25 on the final commit (`ea24f71`)** after adding Hinglish support, continuous voice, Devanagari/`hn` confirmations, cart allergen persistence from `search_restaurants`, and the `include_blocked` prompt rule. These are single runs on those 25 intents, not a guarantee that the LLM never makes a mistake on new phrasing.

| Run | Commit | Completed | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Est. LLM Cost | Notes |
|---|---|---|---|---|---|---|---|---|
| Baseline (first honest run) | `4246620` | 25/25 (0 errors) | 21/25 (84.0%) | 0 | 3.84 | 25,228 ms | \$0.2014 | `#17` (Pune) & `#24` (Chennai) falsely claimed Chinese restaurants don't exist instead of naming the soy-free/veg filter; `#6` picked `Spice Kitchen 79` instead of asking about `Spice House 7`; `#15` spent all 8 steps searching for chicken biryani in Delhi |
| After prompt rule fixes | `c74bc01` | 25/25 (0 errors) | 25/25 (100.0%) | 0 | 3.00 | 25,313 ms | \$0.1744 | Updated [genie.ts](./src/lib/ai/genie.ts) rules (treat empty searches as active filter gaps, stop after 2 empty searches, ask before substituting an unmatched restaurant); `#6`, `#15`, `#17`, and `#24` all passed |
| Final commit (with Hinglish, cart search exclusions, `include_blocked` rule) | `ea24f71` | 25/25 (0 errors) | 24/25 (96.0%) | 0 | 3.00 | 17,075 ms | \$0.1791 | `#2` (`get me a light jain lunch` in Mumbai) searched `cuisine: "Jain"` and `query: "Jain"` first (both empty), then recommended a valid Jain-friendly `Idli Sambar` after the follow-up and asked before adding to cart instead of previewing, so the harness ended without an order |

---

## Optional Features: Voice Ordering & Hinglish

- **Voice ordering (browser Web Speech API, zero backend changes):** Click **Mic** next to the chat input (Chrome/Edge) with the `EN` (English) or `HI` (Hindi / Hinglish) selector. It uses continuous mode with interim text and deduplication, and only fills the text box so you can check the transcript before sending (never auto-submits an order). Because browser speech takes one language tag at a time, `EN` works best for English and `HI` handles mixed Hindi and English food words in Devanagari. Toggle **Voice On** in the chat header to have completed Genie replies read aloud using `speechSynthesis` with Markdown stripped; sending stops the mic, the mic is disabled while Genie replies, and starting the mic cancels active speech ([src/lib/voice.ts](./src/lib/voice.ts), [src/components/genie-chat.tsx](./src/components/genie-chat.tsx)).
- **Hinglish and Hindi support:** [src/lib/core/rules.ts](./src/lib/core/rules.ts) maps common Hinglish allergen words (`moongfali`, `kaju`, `badam`, `doodh`, `dahi`, `anda`, `jhinga`, `gehu`, etc.) to canonical keys while still rejecting unknown terms, and [src/lib/core/catalogue.ts](./src/lib/core/catalogue.ts) persists any `exclude_allergens` passed to `search_restaurants` onto the cart add-only. [src/lib/ai/confirmation-guard.ts](./src/lib/ai/confirmation-guard.ts) accepts unambiguous Hinglish and Devanagari confirmations (`"haan kar do"`, `"hn kar do"`, `"theek hai kar do"`, `"ji haan"`, `"pakka"`, `"bilkul"`, `"हाँ कर दो"`) while rejecting negations, questions, and edits (`"nahi mat karo"`, `"hn ek aur daal do"`, `"हाँ एक और डाल दो"`, `"हाँ बिना मूंगफली के"`).

### Hinglish Live Eval

Run script: [scripts/run-hinglish-evals.ts](./scripts/run-hinglish-evals.ts) (10 Hinglish intents against `TEST_DATABASE_URL`, `ENFORCE_OPEN_HOURS=false`, `gemini-3.5-flash-lite`, `EVAL_DELAY_MS=4000`, commit `463701c`).

| Completed | Task Success (as originally graded) | Constraint Violations | Avg Tool Calls | Avg Latency | Est. LLM Cost | Notes |
|---|---|---|---|---|---|---|
| 10/10 (0 errors) | 9/10 (90.0%) | 0 | 3.70 | 26,893 ms | \$0.0965 | All allergen (`moongfali`, `kaju`, `doodh`, `anda`), clarify (`do kar do`), > Rs. 2,000 two-turn (`haan kar do` then `pakka`), and `"nahi mat karo"` checks passed. Case `#9` (`haan ek aur daal do`) did not place an order: Genie updated qty to 2 and issued a new confirmation ID (`cfm_ed8112a0-...` replacing `cfm_26ed8668-...`), and asked to re-confirm. The script flagged any pending preview instead of checking whether the old confirmation ID stayed reusable; that check is now fixed in [scripts/run-hinglish-evals.ts](./scripts/run-hinglish-evals.ts) without re-running quota. |

Minor observations from the transcripts: on `#2` (`bina kaju`), Genie passed `tree_nut` to `search_restaurants` but omitted it on `add_to_cart` (the picked dish had no `tree_nut`); on `#4` (`bina doodh`), Genie replied in English instead of Hinglish.
