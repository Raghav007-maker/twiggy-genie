import { createMcpHandler } from '@modelcontextprotocol/server';
import { NextResponse } from 'next/server';
import { authenticateBearerToken } from '@/lib/core/auth';
import { AppError } from '@/lib/core/errors';
import { errorJsonNoStore, NO_STORE_HEADERS } from '@/lib/core/http';
import { createTwiggyMcpServer } from '@/lib/mcp/server';

const UNAUTHENTICATED_HEADERS = {
  ...NO_STORE_HEADERS,
  'WWW-Authenticate': 'Bearer realm="twiggy-genie"',
};

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleMcpRequest(request: Request): Promise<Response> {
  let userId: string;
  try {
    const auth = await authenticateBearerToken(request.headers.get('authorization'));
    userId = auth.userId;
  } catch (error) {
    if (error instanceof AppError && error.status === 401) {
      const errRes = errorJsonNoStore(error);
      return NextResponse.json(await errRes.json(), {
        status: 401,
        headers: UNAUTHENTICATED_HEADERS,
      });
    }
    return errorJsonNoStore(error);
  }

  try {
    // Fresh stateless handler + McpServer per authenticated request (zero cross-user state).
    const handler = createMcpHandler(() => createTwiggyMcpServer(userId));
    const response = await handler.fetch(request);
    return withNoStore(response);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

export async function POST(request: Request) {
  return handleMcpRequest(request);
}

export async function GET(request: Request) {
  return handleMcpRequest(request);
}

export async function DELETE(request: Request) {
  return handleMcpRequest(request);
}
