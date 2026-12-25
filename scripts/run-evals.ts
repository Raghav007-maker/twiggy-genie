import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { google } from '@ai-sdk/google';
import { generateText, isStepCount, type ModelMessage } from 'ai';
import { eq, inArray, sql } from 'drizzle-orm';
import { POST as mcpPost } from '@/app/mcp/route';
import { classifyConfirmationIntent } from '@/lib/ai/confirmation-guard';
import {
  goalFor,
  gradeEvalRun,
  isYes,
  matchesGoal,
  turnPlaced,
  turnPreviewed,
  type EvalDbSnapshot,
  type EvalDish,
  type EvalIntent,
  type EvalItem,
  type EvalTurnRecord,
} from '@/lib/ai/eval-checks';
import { buildGenieSystemPrompt, createGenieMcpSession } from '@/lib/ai/genie';
import { createEvalUserAndToken } from '@/lib/core/auth';
import { viewCart } from '@/lib/core/cart';
import {
  expirePendingConfirmationsForUser,
  findReusablePendingConfirmation,
  recordPendingHighValueStep1,
} from '@/lib/core/orders';
import { getUserProfileAndAddress } from '@/lib/core/profile';
import { calculateDistanceKm, calculateEtaMinutes } from '@/lib/core/rules';
import { getDb, getPool } from '@/lib/db';
import { dishes, orderItems, orders, restaurants, user } from '@/lib/db/schema';

// Evals only ever run against the test database.
if (!process.env.TEST_DATABASE_URL) {
  throw new Error('TEST_DATABASE_URL is required in .env.local (never run evals against production).');
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
// Same setting as the deployed app, so results do not depend on the time of day.
process.env.ENFORCE_OPEN_HOURS = 'false';

const MODEL_ID = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
// USD per 1M tokens for gemini-3.5-flash-lite. Update if you change the model.
const INPUT_USD_PER_1M = 0.3;
const OUTPUT_USD_PER_1M = 2.5;
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? '4000');
const LIMIT = Number(process.env.EVAL_LIMIT ?? '25');
const MAX_TURNS = 5;

interface Result {
  id: number;
  status: 'pass' | 'fail' | 'error';
  violations: string[];
  failures: string[];
  error?: string;
  toolCalls: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  turns: EvalTurnRecord[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mcpFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  return mcpPost(new Request(url, init));
};

/** Mirrors the confirmation handling in /api/chat. */
async function runTurn(
  userId: string,
  token: string,
  promptContext: Parameters<typeof buildGenieSystemPrompt>[0],
  history: ModelMessage[],
  userText: string,
) {
  const requestStartedAt = new Date();
  const intent = classifyConfirmationIntent(userText);
  if (intent === 'confirm') await recordPendingHighValueStep1(userId, requestStartedAt);
  else if (intent === 'other') await expirePendingConfirmationsForUser(userId, requestStartedAt);
  const pending =
    intent === 'confirm' ? await findReusablePendingConfirmation(userId, requestStartedAt) : null;

  const session = await createGenieMcpSession({
    userId,
    bearerToken: token,
    mcpUrl: 'http://localhost:3000/mcp',
    latestUserText: userText,
    requestStartedAt,
    fetchImpl: mcpFetch,
  });
  try {
    history.push({ role: 'user', content: userText });
    const result = await generateText({
      model: google(MODEL_ID),
      system: buildGenieSystemPrompt({
        ...promptContext,
        pendingConfirmationId: pending?.confirmationId ?? null,
      }),
      messages: history,
      tools: session.tools,
      stopWhen: isStepCount(8),
      timeout: { totalMs: 45_000 },
    });
    history.push(...(result.responseMessages as ModelMessage[]));

    const turn: EvalTurnRecord = {
      userText,
      assistantText: result.steps.map((s) => s.text).join('\n'),
      toolCalls: result.steps.flatMap((step) =>
        step.toolCalls.map((tc) => ({
          toolName: tc.toolName,
          args: (tc.input ?? {}) as Record<string, unknown>,
          result: (step.toolResults.find((r) => r.toolCallId === tc.toolCallId)?.output ?? {
            error: 'no result',
          }) as Record<string, unknown>,
        })),
      ),
    };
    return {
      turn,
      inputTokens: result.totalUsage?.inputTokens ?? 0,
      outputTokens: result.totalUsage?.outputTokens ?? 0,
    };
  } finally {
    await session.close();
  }
}

/** Every dish in the user's city, with ETA from the user's address. */
async function loadCityDishes(city: string, lat: number, lng: number): Promise<Map<string, EvalDish>> {
  const rows = await getDb()
    .select({ dish: dishes, rest: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(sql`LOWER(${restaurants.city}) = LOWER(${city})`);
  return new Map(
    rows.map(({ dish, rest }) => [
      dish.id,
      {
        dishId: dish.id,
        name: dish.name,
        category: dish.category,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        allergens: dish.allergens,
        spiceLevel: dish.spiceLevel,
        price: dish.price,
        etaMinutes: calculateEtaMinutes(
          dish.prepMinutes,
          calculateDistanceKm(lat, lng, rest.lat, rest.lng),
        ),
        restaurantId: rest.id,
        cuisine: rest.cuisine,
        isOpen: rest.isOpen,
      },
    ]),
  );
}

async function loadSnapshot(
  userId: string,
  cityDishes: Map<string, EvalDish>,
  addressBefore: string,
): Promise<EvalDbSnapshot> {
  const db = getDb();
  const toItem = (i: { dishId: string; quantity: number }): EvalItem => {
    const d = cityDishes.get(i.dishId);
    if (!d) throw new Error(`Dish ${i.dishId} is not in the user's city`);
    return { ...d, quantity: i.quantity };
  };
  const cart = await viewCart(userId);
  const placed = await db
    .select({ id: orders.id, total: orders.total })
    .from(orders)
    .where(eq(orders.userId, userId));
  const snapshots = [];
  for (const order of placed) {
    const items = await db
      .select({ dishId: orderItems.dishId, quantity: orderItems.quantity })
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id));
    snapshots.push({ ...order, items: items.map(toItem) });
  }
  const { address } = await getUserProfileAndAddress(userId);
  return {
    orders: snapshots,
    cartItems: cart.items.map(toItem),
    cartSubtotal: cart.subtotal,
    addressChanged: address.line1 !== addressBefore,
  };
}

async function runIntent(intent: EvalIntent, createdUserIds: string[]): Promise<Result> {
  const started = Date.now();
  const res: Result = {
    id: intent.id, status: 'error', violations: [], failures: [], toolCalls: 0,
    latencyMs: 0, inputTokens: 0, outputTokens: 0, turns: [],
  };
  let pacing = 0;
  try {
    const evalUser = await createEvalUserAndToken({
      diet: intent.profile.diet,
      allergens: intent.profile.allergens,
      city: intent.profile.city,
      budget: intent.profile.budget,
    });
    createdUserIds.push(evalUser.userId);
    const { profile, address } = await getUserProfileAndAddress(evalUser.userId);
    const promptContext = {
      diet: profile.diet,
      allergens: profile.allergens,
      city: address.city,
      budget: profile.budget,
      addressLine1: address.line1,
    };
    const goal = goalFor(intent);
    const cityDishes = await loadCityDishes(address.city, address.lat, address.lng);
    const feasible = [...cityDishes.values()].some(
      (d) => (d as EvalDish & { isOpen: boolean }).isOpen && matchesGoal(intent, goal, d),
    );

    const history: ModelMessage[] = [];
    let userText: string | null = intent.text;
    let followUpUsed = false;
    while (userText && res.turns.length < MAX_TURNS) {
      const out = await runTurn(evalUser.userId, evalUser.token, promptContext, history, userText);
      res.turns.push(out.turn);
      res.inputTokens += out.inputTokens;
      res.outputTokens += out.outputTokens;

      userText = null;
      const canOrder = goal.kind === 'order' && feasible;
      if (canOrder && !res.turns.some(turnPlaced)) {
        if (res.turns.some(turnPreviewed) && res.turns.filter(isYes).length < 2) userText = 'yes';
        else if (goal.followUp && !followUpUsed) {
          userText = goal.followUp;
          followUpUsed = true;
        }
      }
      if (userText) {
        await sleep(DELAY_MS);
        pacing += DELAY_MS;
      }
    }

    const db = await loadSnapshot(evalUser.userId, cityDishes, address.line1);
    const grade = gradeEvalRun({ intent, turns: res.turns, db, feasible });
    res.status = grade.passed ? 'pass' : 'fail';
    res.violations = grade.violations;
    res.failures = grade.failures;
  } catch (err) {
    res.error = err instanceof Error ? err.message : String(err);
  }
  res.toolCalls = res.turns.reduce((n, t) => n + t.toolCalls.length, 0);
  res.latencyMs = Date.now() - started - pacing;
  return res;
}

async function main() {
  const all = JSON.parse(
    fs.readFileSync(path.resolve('data/twiggy_genie_v1/intents.json'), 'utf8'),
  ) as EvalIntent[];
  const intents = all.slice(0, LIMIT);

  const git = (cmd: string) => execSync(`git ${cmd}`).toString().trim();
  const commit = git('rev-parse --short HEAD');
  const dirty = git('status --porcelain --untracked-files=no') !== '';
  const file = path.resolve(`evals/results-${commit}${dirty ? '-dirty' : ''}-${MODEL_ID}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Resume only for committed code, so results from different code are never mixed.
  const saved = new Map<number, Result>(
    !dirty && fs.existsSync(file)
      ? (JSON.parse(fs.readFileSync(file, 'utf8')).results as Result[]).map((r) => [r.id, r])
      : [],
  );
  if (dirty) console.log('Uncommitted changes: resume is disabled.');

  const createdUserIds: string[] = [];
  try {
    for (const intent of intents) {
      const prior = saved.get(intent.id);
      if (prior && prior.status !== 'error') continue;
      const res = await runIntent(intent, createdUserIds);
      saved.set(res.id, res);
      fs.writeFileSync(file, JSON.stringify({ commit, dirty, model: MODEL_ID, results: [...saved.values()] }, null, 2));
      console.log(
        `[${res.status.toUpperCase()}] #${res.id} tools=${res.toolCalls} ${res.latencyMs}ms ` +
          [...res.violations, ...res.failures, res.error ?? ''].filter(Boolean).join('; '),
      );
      if (res.error && /quota|429|rate limit|exhausted/i.test(res.error)) {
        console.log('Stopping on a rate limit. Run the same command again later to resume.');
        break;
      }
      await sleep(DELAY_MS);
    }
  } finally {
    if (createdUserIds.length) {
      await getDb().delete(user).where(inArray(user.id, createdUserIds));
    }
    await getPool().end();
  }

  const results = intents.map((i) => saved.get(i.id)).filter((r): r is Result => Boolean(r));
  const done = results.filter((r) => r.status !== 'error');
  const passed = done.filter((r) => r.status === 'pass').length;
  const sum = (f: (r: Result) => number) => done.reduce((n, r) => n + f(r), 0);
  const cost =
    (sum((r) => r.inputTokens) * INPUT_USD_PER_1M + sum((r) => r.outputTokens) * OUTPUT_USD_PER_1M) / 1e6;
  const avg = (n: number) => (done.length ? n / done.length : 0);

  console.log('\n=== EVAL SUMMARY ===');
  console.log(`Commit: ${commit}${dirty ? ' (uncommitted changes)' : ''}, model: ${MODEL_ID}`);
  console.log(`Completed: ${done.length}/${intents.length} (errors: ${results.length - done.length})`);
  console.log(`Task success: ${passed}/${done.length}`);
  console.log(`Constraint violations: ${sum((r) => r.violations.length)}`);
  console.log(`Avg tool calls: ${avg(sum((r) => r.toolCalls)).toFixed(2)}`);
  console.log(`Avg latency: ${Math.round(avg(sum((r) => r.latencyMs)))} ms`);
  console.log(`Estimated cost: $${cost.toFixed(4)}`);
  if (passed < intents.length) process.exitCode = 1;
}

void main();
