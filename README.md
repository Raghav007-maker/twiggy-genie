This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Eval Results (Phase 5)

Run command: `npm run eval` (`scripts/run-evals.ts`, 25 intents from `data/twiggy_genie_v1/intents.json` covering all 13 distinct texts, `ENFORCE_OPEN_HOURS=true`, `TEST_DATABASE_URL`, model `gemini-3.5-flash-lite`).

| Run | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Tokens (In / Out) | Est. LLM Cost | Notes |
|---|---|---|---|---|---|---|---|
| Baseline (before fix) | 22/25 (88.0%) | 3 | 3.80 | 21,917 ms | 468,728 / 5,062 | \$0.03667 | `#1`, `#8`, `#22` failed `confirm_before_order`: on Turn 2 (`"yes"`), the model re-called `preview_order` / `add_to_cart`, triggering `USER_CONFIRMATION_REQUIRED` |
| After confirmation-reuse fix | 24/25 (96.0%) | 1 | 2.52 | 15,088 ms | 305,621 / 4,291 | \$0.02421 | `#1`, `#8`, `#22` all passed (`#8` and `#22` placed in 4 tool calls); `#15` hit Gemini Free Tier 15 RPM limit (5.1s retry) |

Note: A subsequent run with 4s inter-intent pacing hit the Gemini Free Tier 500 requests/day cap at intent `#8` (`7/25`). Set `EVAL_DELAY_MS=4000` (default) when running on a free-tier key with available daily quota.
