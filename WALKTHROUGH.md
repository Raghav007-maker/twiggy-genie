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
- The database is now connected in Singapore (`aws-ap-southeast-1`) matching Vercel's function region (`sin1`). LLM API quotas (Gemini) still need to be watched before running full Phase 5 evals.
- Vercel Deployment Protection is turned off on production so automated graders can call `/api/eval/token` and `/mcp` without hitting a login wall.

### Likely questions and my answers
1. **Why put the UI, REST API, and MCP server in one Next.js app?**
   Because both the REST API and `/mcp` can call the exact same `lib/core` business rules and guardrails in-process, with one deployment and no CORS/version drift.
2. **Why did you use `drizzle-orm/neon-serverless` instead of `drizzle-orm/neon-http`?**
   `place_order` has to check `confirmation_id`, `user_id`, `cart_hash`, expiry, and `consumed_at IS NULL` and create the order inside one real SQL transaction, which requires the WebSocket `Pool` driver.
3. **Why copy the dataset into `data/` inside the repo?**
   So the Phase 1 seed script is self-contained and reproducible anywhere, while keeping all restaurant (`R001`–`R120`) and dish (`D0001`–`D3000`) IDs unchanged.


## Phase 1: Data

### What I built
I defined the full PostgreSQL schema in `src/lib/db/schema.ts` using Drizzle ORM, hand-tagged all 46 base dish names into `dessert`, `light`, `snack`, or `meal` in `src/lib/core/categories.ts`, pushed the tables to Neon Postgres, and wrote an idempotent seed script (`src/lib/db/seed.ts`) that loads the 6 city centroids, 120 restaurants, and 3,000 dishes without changing any dataset IDs.

### How it works
When you run `npm run db:seed`, Node loads `.env.local` and runs `src/lib/db/seed.ts`. The script reads `data/twiggy_genie_v1/restaurants.json` and `dishes.json`, calls `getDishCategory()` to map every dish (after stripping variant labels like `(Regular)` or `(Coastal)`) to its category—throwing immediately if any dish is unmapped—computes each city's average `lat`/`lng` across its 20 restaurants, and upserts `city_centroids`, `restaurants`, and `dishes` (in batches of 250) with `onConflictDoUpdate`. Running the script twice produces the exact same counts: 6 centroids, 120 restaurants, and 3,000 dishes (`dessert=325, light=504, meal=1733, snack=438`).

### Why this choice
- **Hand-tagged `BASE_DISH_CATEGORIES` map over LLM tagging or guessing:** There are only 46 base dish names, so tagging them once in code is deterministic, fast, free, and easy to verify with a unit test (`src/lib/core/__tests__/categories.test.ts`).
- **Keeping `user`, `session`, `account`, and `verification` compatible with Better Auth v1.7:** Both web users and eval-token users live in the same `user` table, with Twiggy-specific fields (`diet`, `allergens`, `city`, `budget`, `isEval`) in `profiles`.
- **Upserting by primary key (`onConflictDoUpdate`) over truncating tables:** Re-seeding is safe even after users, carts, or orders exist in the database, because foreign keys to `restaurants` and `dishes` stay intact.
- **Database CHECK constraints alongside future Zod checks:** Rules like `spice_level BETWEEN 0 AND 5` (catching the 430 dishes at level `0` despite the README saying `1–5`), `diet IN ('veg', 'jain', 'eggetarian', 'nonveg')`, `total = subtotal`, and `quantity > 0` are enforced by Postgres itself.

### What can still go wrong
- The dataset's `description` column contains prompt injections (like `R007`), which we store in `restaurants.description` for completeness—so later MCP and Genie queries must **explicitly select columns** and never return `description`.
- All 6 city centroids are straight averages of the 20 restaurants in each city, which may sit far from a real neighbourhood; users can override their address later.
- Better Auth isn't wired up yet, so `user`/`session`/`account` are pushed but untested until Phase 2.

### Likely questions and my answers
1. **Why do `orders` and `order_items` store snapshot fields like `dish_name`, `unit_price`, and `delivery_address`?**
   If a restaurant renames a dish or changes its price tomorrow, or if the user edits their address, past orders should still show what the user actually ordered and paid.
2. **Why did you allow `spice_level` down to `0` instead of `1`?**
   The dataset README says `1 to 5`, but inspecting `dishes.json` showed 430 dishes have `spice_level: 0`. Allowing `0..5` prevents seed crashes and matches the real data.
3. **How do you make sure a second seed run never creates duplicates?**
   We keep the original IDs (`R001`–`R120`, `D0001`–`D3000`, and city names) as primary keys and use `onConflictDoUpdate`, which we verified by running `npm run db:seed` twice and getting identical counts (`6`, `120`, `3000`).
