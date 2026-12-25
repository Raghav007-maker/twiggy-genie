import { describe, expect, it } from 'vitest';
import { filterDisplayTokens, normalizeTokenLabel } from '../mcp-token-card';

describe('McpTokenCard helpers', () => {
  it('defaults empty or whitespace labels to mcp-client and caps at 80 chars', () => {
    expect(normalizeTokenLabel('')).toBe('mcp-client');
    expect(normalizeTokenLabel('   ')).toBe('mcp-client');
    expect(normalizeTokenLabel('  claude-desktop  ')).toBe('claude-desktop');
    expect(normalizeTokenLabel('x'.repeat(100)).length).toBe(80);
  });

  it('filters out revoked tokens and ephemeral Genie tokens', () => {
    const filtered = filterDisplayTokens([
      { id: '1', label: 'claude', lastUsedAt: null, revokedAt: null, createdAt: '2026-12-25T00:00:00Z' },
      { id: '2', label: 'genie-ephemeral', lastUsedAt: null, revokedAt: null, createdAt: '2026-12-25T00:00:00Z' },
      { id: '3', label: 'old', lastUsedAt: null, revokedAt: '2026-12-25T01:00:00Z', createdAt: '2026-12-25T00:00:00Z' },
    ]);
    expect(filtered.map((t) => t.id)).toEqual(['1']);
  });
});
