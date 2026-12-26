'use client';

import { useEffect, useState } from 'react';

export interface TokenMetadata {
  id: string;
  label: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export function normalizeTokenLabel(raw: string): string {
  const cleaned = raw.trim().slice(0, 80);
  return cleaned || 'mcp-client';
}

export function filterDisplayTokens(tokens: readonly TokenMetadata[]): TokenMetadata[] {
  return tokens.filter((t) => !t.revokedAt && t.label !== 'genie-ephemeral');
}

/**
 * Compact sidebar card for minting and copying per-user `/mcp` Bearer tokens.
 */
export function McpTokenCard() {
  const [tokens, setTokens] = useState<TokenMetadata[]>([]);
  const [label, setLabel] = useState('');
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch('/api/tokens', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { tokens?: TokenMetadata[] };
        if (!cancelled && Array.isArray(data.tokens)) {
          setTokens(filterDisplayTokens(data.tokens));
        }
      } catch {
        // Ignore transient load error; user can still mint a token.
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleGenerate() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const res = await fetch('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: normalizeTokenLabel(label) }),
      });
      const data = (await res.json()) as {
        id?: string;
        label?: string;
        token?: string;
        error?: { message?: string };
      };
      if (!res.ok || !data.token) {
        setError(data.error?.message || 'Could not generate MCP token.');
        return;
      }
      setMintedToken(data.token);
      setLabel('');
      const refresh = await fetch('/api/tokens', { cache: 'no-store' });
      if (refresh.ok) {
        const refreshed = (await refresh.json()) as { tokens?: TokenMetadata[] };
        if (Array.isArray(refreshed.tokens)) {
          setTokens(filterDisplayTokens(refreshed.tokens));
        }
      }
    } catch {
      setError('Network error while generating MCP token.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy() {
    if (!mintedToken) return;
    try {
      await navigator.clipboard.writeText(mintedToken);
      setCopied(true);
    } catch {
      setError('Clipboard copy failed — copy the token manually.');
    }
  }

  async function handleRevoke(tokenId: string) {
    if (revokingId) return;
    setRevokingId(tokenId);
    setError(null);
    try {
      const res = await fetch(`/api/tokens/${encodeURIComponent(tokenId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        setError(data.error?.message || 'Could not revoke MCP token.');
        return;
      }
      setTokens((prev) => prev.filter((t) => t.id !== tokenId));
    } catch {
      setError('Network error while revoking MCP token.');
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-stone-900">MCP Bearer Token</h2>
        <span className="text-[11px] font-medium text-stone-500">/mcp</span>
      </div>
      <p className="mt-1 text-xs text-stone-500">
        Generate a Bearer token to connect Claude Desktop, MCP Inspector, or Antigravity to your account.
      </p>

      <div className="mt-3 flex gap-1.5">
        <input
          type="text"
          value={label}
          maxLength={80}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Label (e.g. claude-desktop)"
          aria-label="MCP token label"
          className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-900 focus:border-orange-500 focus:outline-none"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleGenerate()}
          className="shrink-0 rounded-lg bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-50"
        >
          {busy ? 'Creating...' : 'Generate'}
        </button>
      </div>

      {error && (
        <p className="mt-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
          {error}
        </p>
      )}

      {mintedToken && (
        <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs">
          <p className="font-semibold text-amber-950">Shown once — copy now:</p>
          <code className="mt-1 block break-all rounded bg-white px-2 py-1.5 font-mono text-[11px] text-stone-900">
            {mintedToken}
          </code>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="rounded-md bg-stone-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-stone-800"
            >
              {copied ? 'Copied!' : 'Copy token'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMintedToken(null);
                setCopied(false);
              }}
              className="rounded-md border border-stone-300 bg-white px-2.5 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-50"
            >
              Hide
            </button>
          </div>
        </div>
      )}

      {tokens.length > 0 && (
        <ul className="mt-3 space-y-1.5 border-t border-stone-100 pt-2.5 text-[11px] text-stone-600">
          {tokens.slice(0, 3).map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-stone-800">{t.label}</span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="text-stone-400">
                  {new Date(t.createdAt).toLocaleDateString()}
                </span>
                <button
                  type="button"
                  disabled={revokingId === t.id}
                  onClick={() => void handleRevoke(t.id)}
                  className="font-semibold text-red-600 hover:underline disabled:opacity-50"
                >
                  {revokingId === t.id ? 'Revoking...' : 'Revoke'}
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
