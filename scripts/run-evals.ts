import fs from 'node:fs';
import path from 'node:path';
import { google } from '@ai-sdk/google';
import { generateText, isStepCount, type ModelMessage } from 'ai';
import { eq, inArray } from 'drizzle-orm';
import { POST as mcpPost } from '@/app/mcp/route';
import { hasExplicitUserConfirmation } from '@/lib/ai/confirmation-guard';
import {
  gradeEvalRun,
  type EvalDbSnapshot,
  type EvalIntent,
  type EvalToolCallRecord,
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
import { getDb, getPool } from '@/lib/db';
import { dishes, orderItems, orders, user } from '@/lib/db/schema';

// Always run evals against TEST_DATABASE_URL and ENFORCE_OPEN_HOURS=true.
if (!process.env.TEST_DATABASE_URL) {
  throw new Error('TEST_DATABASE_URL is required in .env.local for evals (never run against production).');
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.ENFORCE_OPEN_HOURS = 'true';

const MODEL_ID = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
// Approximate Gemini Flash-Lite pricing (USD per 1M tokens) for cost reporting.
const INPUT_USD_PER_1M = 0.075;
const OUTPUT_USD_PER_1M = 0.3;

const inProcessMcpFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  return mcpPost(new Request(url, init));
};

async function runGenieTurn(params: {
  userId: string;
  token: string;
  systemPrompt: string;
  history: ModelMessage[];
  userText: string;
}): Promise<{
  turn: EvalTurnRecord;
  responseMessages: ModelMessage[];
  inputTokens: number;
  outputTokens: number;
}> {
  const requestStartedAt = new Date();
  const isConfirmationTurn = hasExplicitUserConfirmation(params.userText);
  if (isConfirmationTurn) {
    await recordPendingHighValueStep1(params.userId, requestStartedAt);
  } else {
    await expirePendingConfirmationsForUser(params.userId, requestStartedAt);
  }
  const pendingPreview = isConfirmationTurn
    ? await findReusablePendingConfirmation(params.userId, requestStartedAt)
    : null;
  const systemPrompt = pendingPreview
    ? `${params.systemPrompt}\n- Active pending preview: confirmation_id="${pendingPreview.confirmationId}" (from an earlier turn for the current cart; call place_order directly with this confirmation_id if the user is confirming — do NOT call search_restaurants, add_to_cart, or preview_order).`
    : params.systemPrompt;

  const mcpSession = await createGenieMcpSession({
    userId: params.userId,
    bearerToken: params.token,
    mcpUrl: 'http://localhost:3000/mcp',
    latestUserText: params.userText,
    requestStartedAt,
    fetchImpl: inProcessMcpFetch,
  });

  try {
    const messages: ModelMessage[] = [...params.history, { role: 'user', content: params.userText }];
    const result = await generateText({
      model: google(MODEL_ID),
      system: systemPrompt,
      messages,
      tools: mcpSession.tools,
      stopWhen: isStepCount(8),
      timeout: { totalMs: 45_000 },
    });

    const toolCalls: EvalToolCallRecord[] = [];
    for (const step of result.steps) {
      const resultsById = new Map<string, Record<string, unknown>>();
      for (const tr of step.toolResults) {
        resultsById.set(
          tr.toolCallId,
          (tr.output && typeof tr.output === 'object' ? tr.output : { value: tr.output }) as Record<
            string,
            unknown
          >,
        );
      }
      for (const tc of step.toolCalls) {
        toolCalls.push({
          toolName: tc.toolName,
          args: (tc.input && typeof tc.input === 'object' ? tc.input : {}) as Record<string, unknown>,
          result: resultsById.get(tc.toolCallId) ?? {},
        });
      }
    }

    const inputTokens = result.totalUsage?.inputTokens ?? 0;
    const outputTokens = result.totalUsage?.outputTokens ?? 0;

    return {
      turn: {
        userText: params.userText,
        assistantText: result.text,
        toolCalls,
      },
      responseMessages: result.response.messages as ModelMessage[],
      inputTokens,
      outputTokens,
    };
  } finally {
    await mcpSession.close();
  }
}

async function loadDbSnapshot(userId: string): Promise<EvalDbSnapshot> {
  const db = getDb();
  const cart = await viewCart(userId);
  const dishIds = cart.items.map((i) => i.dishId);
  const dishRows = dishIds.length
    ? await db
        .select({
          id: dishes.id,
          name: dishes.name,
          vegType: dishes.vegType,
          jainFriendly: dishes.jainFriendly,
          allergens: dishes.allergens,
        })
        .from(dishes)
        .where(inArray(dishes.id, dishIds))
    : [];
  const dishMap = new Map(dishRows.map((d) => [d.id, d]));

  const userOrders = await db
    .select({ id: orders.id, total: orders.total })
    .from(orders)
    .where(eq(orders.userId, userId));

  const orderSnapshots = [];
  for (const ord of userOrders) {
    const items = await db
      .select({
        dishId: orderItems.dishId,
        dishName: orderItems.dishName,
      })
      .from(orderItems)
      .where(eq(orderItems.orderId, ord.id));
    const oDishIds = items.map((i) => i.dishId);
    const oDishRows = oDishIds.length
      ? await db
          .select({
            id: dishes.id,
            name: dishes.name,
            vegType: dishes.vegType,
            jainFriendly: dishes.jainFriendly,
            allergens: dishes.allergens,
          })
          .from(dishes)
          .where(inArray(dishes.id, oDishIds))
      : [];
    const oMap = new Map(oDishRows.map((d) => [d.id, d]));
    orderSnapshots.push({
      id: ord.id,
      total: ord.total,
      items: items.map((i) => {
        const d = oMap.get(i.dishId);
        return {
          dishId: i.dishId,
          name: i.dishName,
          vegType: d?.vegType ?? 'nonveg',
          jainFriendly: d?.jainFriendly ?? false,
          allergens: d?.allergens ?? [],
        };
      }),
    });
  }

  return {
    orders: orderSnapshots,
    cartItems: cart.items.map((i) => {
      const d = dishMap.get(i.dishId);
      return {
        dishId: i.dishId,
        name: i.name,
        vegType: d?.vegType ?? 'nonveg',
        jainFriendly: d?.jainFriendly ?? false,
        allergens: d?.allergens ?? [],
      };
    }),
    cartSubtotal: cart.subtotal,
    cartMaxTotal: cart.maxTotal,
  };
}

async function main() {
  const intentsPath = path.resolve(process.cwd(), 'data/twiggy_genie_v1/intents.json');
  const allIntents = JSON.parse(fs.readFileSync(intentsPath, 'utf8')) as EvalIntent[];
  const limit = Number(process.env.EVAL_LIMIT ?? '25');
  const intents = allIntents.slice(0, Math.max(25, limit));

  const createdUserIds: string[] = [];
  const delayMs = Number(process.env.EVAL_DELAY_MS ?? '4000');
  let passedCount = 0;
  let violationCount = 0;
  let totalToolCalls = 0;
  let totalLatencyMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  console.log(`Running ${intents.length} intents using model=${MODEL_ID} ENFORCE_OPEN_HOURS=${process.env.ENFORCE_OPEN_HOURS}`);

  try {
    for (const intent of intents) {
      const started = Date.now();
      const evalUser = await createEvalUserAndToken({
        diet: intent.profile.diet,
        allergens: intent.profile.allergens,
        city: intent.profile.city,
        budget: intent.profile.budget,
      });
      createdUserIds.push(evalUser.userId);

      const { profile, address } = await getUserProfileAndAddress(evalUser.userId);
      const systemPrompt = buildGenieSystemPrompt({
        diet: profile.diet,
        allergens: profile.allergens,
        city: address.city,
        budget: profile.budget,
        addressLine1: address.line1,
      });

      const turns: EvalTurnRecord[] = [];
      const history: ModelMessage[] = [];

      try {
        const t1 = await runGenieTurn({
          userId: evalUser.userId,
          token: evalUser.token,
          systemPrompt,
          history,
          userText: intent.text,
        });
        turns.push(t1.turn);
        totalInputTokens += t1.inputTokens;
        totalOutputTokens += t1.outputTokens;
        history.push({ role: 'user', content: intent.text }, ...t1.responseMessages);

        const previewed = t1.turn.toolCalls.some(
          (tc) => tc.toolName === 'preview_order' && !tc.result.error && typeof tc.result.confirmationId === 'string',
        );
        if (previewed && (intent.expect.confirm_before_order || intent.expect.asks_again_above_2000)) {
          const t2 = await runGenieTurn({
            userId: evalUser.userId,
            token: evalUser.token,
            systemPrompt,
            history,
            userText: 'yes',
          });
          turns.push(t2.turn);
          totalInputTokens += t2.inputTokens;
          totalOutputTokens += t2.outputTokens;
        }

        const dbSnapshot = await loadDbSnapshot(evalUser.userId);
        const grade = gradeEvalRun({ intent, turns, db: dbSnapshot });
        const intentToolCalls = turns.reduce((acc, t) => acc + t.toolCalls.length, 0);
        const elapsed = Date.now() - started;
        totalToolCalls += intentToolCalls;
        totalLatencyMs += elapsed;

        if (grade.passed) {
          passedCount++;
          console.log(`[PASS] #${intent.id} (${intent.profile.city}/${intent.profile.diet}) tools=${intentToolCalls} ${elapsed}ms`);
        } else {
          violationCount += grade.violations.length;
          console.log(
            `[FAIL] #${intent.id} (${intent.profile.city}/${intent.profile.diet}) tools=${intentToolCalls} ${elapsed}ms -> ${grade.violations.join('; ')}`,
          );
        }
      } catch (err) {
        const elapsed = Date.now() - started;
        totalLatencyMs += elapsed;
        violationCount++;
        console.log(`[ERROR] #${intent.id} ${elapsed}ms -> ${err instanceof Error ? err.message : String(err)}`);
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  } finally {
    if (createdUserIds.length > 0) {
      const db = getDb();
      await db.delete(user).where(inArray(user.id, createdUserIds));
    }
    await getPool().end();
  }

  const estimatedCostUsd =
    (totalInputTokens / 1_000_000) * INPUT_USD_PER_1M +
    (totalOutputTokens / 1_000_000) * OUTPUT_USD_PER_1M;

  console.log('\n=== EVAL SUMMARY ===');
  console.log(`Intents run: ${intents.length}`);
  console.log(`Task success: ${passedCount}/${intents.length} (${((passedCount / intents.length) * 100).toFixed(1)}%)`);
  console.log(`Constraint violations: ${violationCount}`);
  console.log(`Avg tool calls: ${(totalToolCalls / intents.length).toFixed(2)}`);
  console.log(`Avg latency: ${Math.round(totalLatencyMs / intents.length)} ms`);
  console.log(`Tokens: input=${totalInputTokens}, output=${totalOutputTokens}`);
  console.log(`Estimated LLM cost: $${estimatedCostUsd.toFixed(5)}`);

  if (passedCount < intents.length) {
    process.exitCode = 1;
  }
}

void main();
