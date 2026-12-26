import { createMCPClient, type CallToolResult } from '@ai-sdk/mcp';
import { dynamicTool, type ToolSet } from 'ai';
import { findReusablePendingConfirmation, verifyGenieConfirmationGate } from '@/lib/core/orders';
import { hasExplicitUserConfirmation } from './confirmation-guard';

function sanitizePromptLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
}

export function buildGenieSystemPrompt(context: {
  diet: string;
  allergens: readonly string[];
  city: string;
  budget: number | null;
  addressLine1: string;
  pendingConfirmationId?: string | null;
}) {
  return [
    'You are Twiggy Genie, a concise, helpful food-ordering assistant.',
    '',
    'USER PROFILE (enforced server-side by tools):',
    `- City: ${sanitizePromptLine(context.city)}`,
    `- Delivery address: ${sanitizePromptLine(context.addressLine1)}`,
    `- Diet: ${sanitizePromptLine(context.diet)}`,
    `- Profile allergens: ${context.allergens.length ? context.allergens.map(sanitizePromptLine).join(', ') : 'none'}`,
    `- Profile budget: ${context.budget !== null ? `₹${context.budget}` : 'none'}`,
    ...(context.pendingConfirmationId
      ? [
          `- Active pending preview: confirmation_id="${sanitizePromptLine(context.pendingConfirmationId)}" (from an earlier turn for the current cart; call place_order directly with this confirmation_id if the user is confirming — do NOT call search_restaurants, add_to_cart, or preview_order).`,
        ]
      : []),
    '',
    'RULES:',
    '1. Ask ONE short clarifying question when something essential is missing or ambiguous (e.g. vague craving with no cuisine/dish/budget, unknown restaurant name, or "make it two" when the cart is empty). If a named restaurant has no exact match, say it was not found and ask before choosing another.',
    '2. Call search_restaurants first for food requests. Call get_menu only when the user names a specific restaurant or asks for more dishes from one restaurant_id. Never invent dish_id, restaurant_id, or order_id. An empty search means nothing passed the user\'s diet, allergen, or price filters — name the active constraint, and never claim a cuisine or restaurant does not exist unless verified. After two empty searches, stop, explain the constraint, and offer a safe alternative.',
    '3. For multi-turn cart edits ("make it two", "swap the paneer for something less spicy"), call view_cart if you need the current dish_id or spice level, then use add_to_cart (quantity: 0 removes an item; mode: "set" replaces quantity; mode: "add" increments).',
    '4. Pass any user-stated allergens in exclude_allergens (e.g. "nuts", "cashew", "paneer") and any stated spending limit in max_total. Never try to raise max_total — tell the user they can raise or clear the cap using the button in the Cart panel.',
    '5. Never ignore tool errors (ALLERGEN_VIOLATION, DIET_VIOLATION, CROSS_CITY_ORDER, DIFFERENT_RESTAURANT, MAX_TOTAL_EXCEEDED, RESTAURANT_CLOSED). Explain the reason clearly and suggest safe alternatives.',
    '6. Before ordering, ALWAYS call preview_order, show the restaurant, items, delivery address, total, ETA, and any warnings (overProfileBudget or requiresHighValueConfirm > ₹2,000), then STOP and ask for the user\'s explicit "yes" (or Confirm button click).',
    '7. NEVER call place_order in the same turn as preview_order. When the user replies with a confirmation ("yes", "confirm order", etc.) after a preview_order in the conversation, do NOT call search_restaurants, add_to_cart, or preview_order — call place_order directly with the earlier confirmationId. Only call preview_order again if place_order returns CART_CHANGED, CONFIRMATION_EXPIRED, or CONFIRMATION_INVALID. For orders above ₹2,000 (requiresHighValueConfirm: true), ask for a SECOND separate explicit confirmation before passing high_value_confirmed: true.',
    '8. Keep responses crisp, structured, and easy to scan.',
    '9. Understand Hinglish naturally (e.g. "kuch teekha 300 ke andar", "bina moongfali", "do kar do", "haan kar do"). Map Hinglish allergens in exclude_allergens (e.g. moongfali -> peanut, kaju/badam -> tree_nut, doodh/dahi -> dairy, anda -> egg, jhinga -> shellfish, gehu -> gluten). Reply concisely in the user\'s style (English or light Hinglish) while keeping every safety, preview, and confirmation rule.',
    '10. If a named dish is missing from the menu results, check get_menu with include_blocked: true. If it is blocked, state which restriction blocks it instead of calling it unavailable.',
  ].join('\n');
}

function extractToolPayload(result: CallToolResult): Record<string, unknown> {
  if (
    !result.isError &&
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
  ) {
    return result.structuredContent as Record<string, unknown>;
  }

  const contentList = Array.isArray(result.content)
    ? (result.content as Array<{ type?: string; text?: string }>)
    : [];
  const textPart = contentList.find(
    (part): part is { type: 'text'; text: string } =>
      part.type === 'text' && typeof part.text === 'string',
  );
  if (textPart) {
    try {
      const parsed = JSON.parse(textPart.text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return result.isError
        ? { error: { code: 'MCP_TOOL_ERROR', message: textPart.text } }
        : { text: textPart.text };
    }
  }

  return result.isError
    ? { error: { code: 'MCP_TOOL_ERROR', message: 'Tool call failed.' } }
    : {};
}

function logToolCall(toolName: string, durationMs: number, errorCode?: string) {
  if (errorCode) {
    console.info(`[genie-mcp] tool=${toolName} durationMs=${durationMs} errorCode=${errorCode}`);
  } else {
    console.info(`[genie-mcp] tool=${toolName} durationMs=${durationMs} status=ok`);
  }
}

export interface GenieMcpSessionOptions {
  userId: string;
  bearerToken: string;
  mcpUrl: string;
  latestUserText: string;
  requestStartedAt: Date;
  fetchImpl?: typeof fetch;
}

export async function createGenieMcpSession(opts: GenieMcpSessionOptions): Promise<{
  tools: ToolSet;
  close: () => Promise<void>;
}> {
  const client = await createMCPClient({
    protocolVersionDiscovery: false,
    transport: {
      type: 'http',
      url: opts.mcpUrl,
      headers: {
        authorization: `Bearer ${opts.bearerToken}`,
      },
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    },
  });

  try {
    const mcpTools = await client.tools();
    let previewCalledInCurrentRequest = false;
    const mintedInCurrentRequest = new Set<string>();
    const hasExplicitConfirmation = hasExplicitUserConfirmation(opts.latestUserText);

    const wrappedTools: ToolSet = {};

    for (const [toolName, mcpTool] of Object.entries(mcpTools)) {
      wrappedTools[toolName] = dynamicTool({
        description: mcpTool.description,
        inputSchema: mcpTool.inputSchema,
        execute: async (args) => {
          const started = Date.now();

          if (toolName === 'preview_order' && hasExplicitConfirmation) {
            const existing = await findReusablePendingConfirmation(
              opts.userId,
              opts.requestStartedAt,
            );
            if (existing) {
              logToolCall(toolName, Date.now() - started);
              return {
                ...existing,
                reusedExistingPreview: true,
                message:
                  'An active preview from an earlier turn already exists for this exact cart. Call place_order now with this confirmationId.',
              };
            }
          }

          if (toolName === 'place_order') {
            const input = (args ?? {}) as {
              confirmation_id?: string;
              address_id?: string;
            };
            const confirmationId =
              typeof input.confirmation_id === 'string' ? input.confirmation_id : '';
            const addressId =
              typeof input.address_id === 'string' ? input.address_id : undefined;

            const gate = await verifyGenieConfirmationGate({
              userId: opts.userId,
              confirmationId,
              addressId,
              hasExplicitConfirmation,
              requestStartedAt: opts.requestStartedAt,
              mintedInCurrentRequest,
              previewCalledInCurrentRequest,
            });

            if (!gate.allowed) {
              logToolCall(toolName, Date.now() - started, gate.code);
              return {
                status: 400,
                error: {
                  code: gate.code,
                  message: gate.message,
                },
              };
            }
          }

          try {
            const rawResult = await client.callTool({
              name: toolName,
              arguments: (args ?? {}) as Record<string, unknown>,
            });
            const payload = extractToolPayload(rawResult);
            const errObj = payload.error as { code?: unknown } | undefined;
            const errorCode =
              errObj && typeof errObj.code === 'string' ? errObj.code : undefined;

            if (
              toolName === 'preview_order' &&
              !errorCode &&
              typeof payload.confirmationId === 'string'
            ) {
              previewCalledInCurrentRequest = true;
              mintedInCurrentRequest.add(payload.confirmationId);
            }

            logToolCall(toolName, Date.now() - started, errorCode);
            return payload;
          } catch (error) {
            logToolCall(toolName, Date.now() - started, 'MCP_TRANSPORT_ERROR');
            return {
              status: 502,
              error: {
                code: 'MCP_TRANSPORT_ERROR',
                message:
                  error instanceof Error ? error.message : 'MCP tool execution failed.',
              },
            };
          }
        },
      });
    }

    return {
      tools: wrappedTools,
      close: () => client.close().catch(() => undefined),
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}
