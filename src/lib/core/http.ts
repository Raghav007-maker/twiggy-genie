import { NextResponse } from 'next/server';
import { toSafeErrorPayload } from './errors';

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export function jsonNoStore<T>(data: T, status = 200) {
  return NextResponse.json(data, { status, headers: NO_STORE_HEADERS });
}

export function errorJsonNoStore(error: unknown) {
  const { status, body } = toSafeErrorPayload(error);
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}
