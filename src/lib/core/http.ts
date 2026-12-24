import { NextResponse } from 'next/server';
import { badRequest, toSafeErrorPayload } from './errors';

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

/**
 * Parses an optional JSON body: empty body resolves to `{}`,
 * whereas non-empty invalid JSON throws `400 INVALID_JSON`.
 */
export async function parseOptionalJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badRequest('INVALID_JSON', 'Request body must be valid JSON.');
  }
}

/** Parses an optional query param as a number without truncating or masking NaN. */
export function parseQueryNumber(value: string | null): unknown {
  if (value === null || value === '') return undefined;
  const n = Number(value);
  return n;
}

/** Parses an optional query param as a strict boolean ('true' | 'false'). */
export function parseQueryBoolean(value: string | null): unknown {
  if (value === null || value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}
