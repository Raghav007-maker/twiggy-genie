# Twiggy Genie — Walkthrough Notes

## Phase 0: Setup

### What I built
I created a single Next.js (TypeScript + Tailwind) project in `E:\twiggy-genie` outside OneDrive, installed the full stack (`ai`, `zod`, `drizzle-orm`, `@neondatabase/serverless`, `better-auth`, `@modelcontextprotocol/server`, `@modelcontextprotocol/client`, `@ai-sdk/mcp`, `@ai-sdk/react`, `@ai-sdk/google`, `vitest`), copied the `twiggy_genie_v1` dataset into `data/`, and added a `/api/health` endpoint backed by Neon's WebSocket `Pool` driver.

### How it works
A `GET /api/health` request hits `src/app/api/health/route.ts`, which calls `getDb()` in `src/lib/db/index.ts`. `getDb()` lazily creates a `@neondatabase/serverless` `Pool` from `DATABASE_URL` and wraps it with `drizzle-orm/neon-serverless`, then runs `SELECT 1` to confirm live Postgres connectivity (or returns `503` if `DATABASE_URL` is not configured yet).

### Why this choice
- **One Next.js app over separate frontend + backend repos:** Eliminates CORS and multi-service deployment overhead while keeping UI, REST APIs, and `/mcp` in one Vercel deployment.
- **Neon WebSocket `Pool` (`drizzle-orm/neon-serverless`) over `neon-http`:** `neon-http` does not support interactive `BEGIN/COMMIT` SQL transactions, which we need later to atomically consume `confirmation_id` and create an order in one transaction.
- **Outside OneDrive:** Avoids Windows file-lock and sync issues on `.next` and `node_modules`.

### What can still go wrong
- `DATABASE_URL` and LLM API keys are not set yet in `.env.local` or Vercel, so `/api/health` will return `503` until Neon is wired up.
- Vercel Deployment Protection must be turned off on the production domain so automated graders can call `/api/eval/token` and `/mcp` without hitting a login wall.

### Likely questions and my answers
1. **Why put the UI, REST API, and MCP server in one Next.js app?**
   Because both the REST API and `/mcp` can call the exact same `lib/core` business rules and guardrails in-process, with one deployment and no CORS/version drift.
2. **Why did you use `drizzle-orm/neon-serverless` instead of `drizzle-orm/neon-http`?**
   `place_order` has to check `confirmation_id`, `user_id`, `cart_hash`, expiry, and `consumed_at IS NULL` and create the order inside one real SQL transaction, which requires the WebSocket `Pool` driver.
3. **Why copy the dataset into `data/` inside the repo?**
   So the Phase 1 seed script is self-contained and reproducible anywhere, while keeping all restaurant (`R001`–`R120`) and dish (`D0001`–`D3000`) IDs unchanged.
