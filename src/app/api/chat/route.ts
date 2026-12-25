import { google } from '@ai-sdk/google';
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  type UIMessage,
} from 'ai';
import { formatChatStreamError } from '@/lib/ai/chat-error';
import {
  chatMessagesRequestSchema,
  classifyConfirmationIntent,
  extractLatestUserText,
  prepareChatMessagesForValidation,
  trimChatHistoryForModel,
} from '@/lib/ai/confirmation-guard';
import { buildGenieSystemPrompt, createGenieMcpSession } from '@/lib/ai/genie';
import {
  checkRateLimit,
  deleteUserTokenById,
  extractBearerToken,
  extractClientIp,
  getRequestUser,
  mintUserToken,
} from '@/lib/core/auth';
import { getChatRateLimits } from '@/lib/core/config';
import { AppError, badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, parseJsonBody } from '@/lib/core/http';
import {
  expirePendingConfirmationsForUser,
  findReusablePendingConfirmation,
  recordPendingHighValueStep1,
} from '@/lib/core/orders';
import { getUserProfileAndAddress } from '@/lib/core/profile';

export const maxDuration = 60;

export async function POST(request: Request) {
  let sessionCleanup: (() => Promise<void>) | null = null;
  let cleanedUp = false;

  const runCleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (sessionCleanup) {
      await sessionCleanup().catch(() => undefined);
    }
  };

  try {
    const { userId, authType } = await getRequestUser(request);
    const ip = extractClientIp(request);
    const limits = getChatRateLimits();

    const [ipMin, ipDaily, userMin, userDaily] = await Promise.all([
      checkRateLimit('chat_ip', ip, limits.ipPerMin, limits.minuteWindowMs),
      checkRateLimit('chat_ip_daily', ip, limits.ipDaily, limits.dailyWindowMs),
      checkRateLimit('chat', userId, limits.userPerMin, limits.minuteWindowMs),
      checkRateLimit('chat_user_daily', userId, limits.userDaily, limits.dailyWindowMs),
    ]);

    if (!ipMin.allowed || !ipDaily.allowed || !userMin.allowed || !userDaily.allowed) {
      throw new AppError(429, 'RATE_LIMITED', 'Chat rate limit reached. Please try again shortly.');
    }

    const body = await parseJsonBody(request);
    const preparedBody = prepareChatMessagesForValidation(body, 16);
    const parsed = chatMessagesRequestSchema.safeParse(preparedBody);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid chat messages payload.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const messages = parsed.data.messages as UIMessage[];
    const requestStartedAt = new Date();
    const latestUserText = extractLatestUserText(messages);
    const confirmIntent = classifyConfirmationIntent(latestUserText);

    if (confirmIntent === 'confirm') {
      await recordPendingHighValueStep1(userId, requestStartedAt);
    } else if (confirmIntent === 'other') {
      await expirePendingConfirmationsForUser(userId, requestStartedAt);
    }
    const pendingPreview =
      confirmIntent === 'confirm'
        ? await findReusablePendingConfirmation(userId, requestStartedAt)
        : null;
    // For 'unclear': keep pending confirmations alive so the user can re-confirm,
    // without allowing place_order to run on this turn.

    const { profile, address } = await getUserProfileAndAddress(userId);

    // Resolve a per-user Bearer token so Genie always calls `/mcp` over HTTP.
    let mcpBearerToken: string;
    let ephemeralTokenId: string | null = null;
    if (authType === 'bearer') {
      const incoming = extractBearerToken(request.headers.get('authorization'));
      if (!incoming) {
        throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token.');
      }
      mcpBearerToken = incoming;
    } else {
      const minted = await mintUserToken(
        userId,
        'genie-ephemeral',
        new Date(Date.now() + 5 * 60_000),
      );
      mcpBearerToken = minted.token;
      ephemeralTokenId = minted.id;
    }

    const mcpOrigin = process.env.MCP_INTERNAL_URL || new URL(request.url).origin;
    const mcpSession = await createGenieMcpSession({
      userId,
      bearerToken: mcpBearerToken,
      mcpUrl: `${mcpOrigin}/mcp`,
      latestUserText,
      requestStartedAt,
    });

    sessionCleanup = async () => {
      await mcpSession.close();
      if (ephemeralTokenId) {
        await deleteUserTokenById(userId, ephemeralTokenId);
      }
    };

    const modelId = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const historyForModel = trimChatHistoryForModel(messages, 16);

    const result = streamText({
      model: google(modelId),
      system: buildGenieSystemPrompt({
        diet: profile.diet,
        allergens: profile.allergens,
        city: address.city,
        budget: profile.budget,
        addressLine1: address.line1,
        pendingConfirmationId: pendingPreview?.confirmationId ?? null,
      }),
      messages: await convertToModelMessages(historyForModel),
      tools: mcpSession.tools,
      maxRetries: 3,
      stopWhen: isStepCount(8),
      timeout: { totalMs: 45_000 },
      onFinish: () => {
        void runCleanup();
      },
      onError: () => {
        void runCleanup();
      },
      onAbort: () => {
        void runCleanup();
      },
    });

    return createUIMessageStreamResponse({
      stream: result.toUIMessageStream({
        onError: (err) => {
          console.error('[chat] stream error:', err instanceof Error ? err.message : err);
          return formatChatStreamError(err);
        },
      }),
      headers: {
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    await runCleanup();
    return errorJsonNoStore(error);
  }
}
