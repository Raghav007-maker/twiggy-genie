import { google } from '@ai-sdk/google';
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  type UIMessage,
} from 'ai';
import { buildGenieSystemPrompt, createGenieTools } from '@/lib/ai/genie';
import { checkRateLimit, getRequestUser } from '@/lib/core/auth';
import { AppError, badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, parseJsonBody } from '@/lib/core/http';
import { getUserProfileAndAddress } from '@/lib/core/profile';

export async function POST(request: Request) {
  try {
    const { userId } = await getRequestUser(request);

    const limit = await checkRateLimit('chat', userId, 30, 60_000);
    if (!limit.allowed) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many chat requests. Please wait a minute.');
    }

    const body = (await parseJsonBody(request)) as { messages?: UIMessage[] } | null;

    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
      throw badRequest('INVALID_INPUT', 'messages array is required.');
    }
    if (body.messages.length > 40) {
      throw badRequest('INVALID_INPUT', 'Conversation too long (max 40 messages). Start a new chat.');
    }

    const { profile, address } = await getUserProfileAndAddress(userId);
    const modelId = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const tools = createGenieTools(userId, body.messages);

    const result = streamText({
      model: google(modelId),
      system: buildGenieSystemPrompt({
        diet: profile.diet,
        allergens: profile.allergens,
        city: address.city,
        budget: profile.budget,
        addressLine1: address.line1,
      }),
      messages: await convertToModelMessages(body.messages),
      tools,
      stopWhen: isStepCount(8),
    });

    return createUIMessageStreamResponse({
      stream: result.toUIMessageStream(),
      headers: {
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
