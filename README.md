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

Run command: `npm run eval` (`scripts/run-evals.ts`, 25 intents from `data/twiggy_genie_v1/intents.json` covering all 13 distinct texts, `TEST_DATABASE_URL`, `ENFORCE_OPEN_HOURS=false` matching the live deployed app so results do not depend on the time of day, model `gemini-3.5-flash-lite`).

| Run | Commit | Completed | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Est. LLM Cost | Notes |
|---|---|---|---|---|---|---|---|---|
| Baseline (first honest run) | `4246620` | 25/25 (0 errors) | 21/25 (84.0%) | 0 | 3.84 | 25,228 ms | \$0.2014 | `#17` (Pune) & `#24` (Chennai) falsely claimed no Chinese restaurants exist instead of naming the soy-free/veg filter constraint; `#6` picked `Spice Kitchen 79` instead of asking about `Spice House 7`; `#15` spent all 8 steps searching for chicken biryani in Delhi |
| After prompt rule fixes | `c74bc01` | 25/25 (0 errors) | 25/25 (100.0%) | 0 | 3.00 | 25,313 ms | \$0.1744 | Fixed Genie prompt rules in [genie.ts](file:///e:/twiggy-genie/src/lib/ai/genie.ts) (empty search = filter gap, stop after 2 empty searches, ask before substituting an unmatched restaurant); `#6`, `#15`, `#17`, `#24` all passed |
