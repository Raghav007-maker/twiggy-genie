'use client';

import { useCallback, useEffect, useState } from 'react';
import { AuthCard } from '@/components/auth-card';
import {
  type AddressSnapshot,
  CartPanel,
  type CartSnapshot,
  type OrderSummary,
  type ProfileSnapshot,
} from '@/components/cart-panel';
import { GenieChat } from '@/components/genie-chat';
import { authClient } from '@/lib/auth-client';

export default function HomePage() {
  const { data: session, isPending, refetch: refetchSession } = authClient.useSession();
  const [cart, setCart] = useState<CartSnapshot | null>(null);
  const [profile, setProfile] = useState<ProfileSnapshot | null>(null);
  const [address, setAddress] = useState<AddressSnapshot | null>(null);
  const [orders, setOrders] = useState<OrderSummary[]>([]);

  const refreshWorkspace = useCallback(async () => {
    try {
      const [cartRes, profileRes, ordersRes] = await Promise.all([
        fetch('/api/cart', { cache: 'no-store' }),
        fetch('/api/profile', { cache: 'no-store' }),
        fetch('/api/orders', { cache: 'no-store' }),
      ]);

      if (cartRes.ok) {
        setCart((await cartRes.json()) as CartSnapshot);
      }
      if (profileRes.ok) {
        const p = (await profileRes.json()) as {
          profile: ProfileSnapshot;
          address: AddressSnapshot;
        };
        setProfile(p.profile);
        setAddress(p.address ?? null);
      }
      if (ordersRes.ok) {
        const o = (await ordersRes.json()) as { orders: OrderSummary[] };
        setOrders(o.orders ?? []);
      }
    } catch {
      // Transient network errors will be retried on next user action or poll.
    }
  }, []);

  useEffect(() => {
    if (!session?.user) return;
    let cancelled = false;
    async function init() {
      await refreshWorkspace();
      if (cancelled) return;
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [session?.user, refreshWorkspace]);

  async function handleSignOut() {
    await authClient.signOut();
    setCart(null);
    setProfile(null);
    setAddress(null);
    setOrders([]);
    await refetchSession();
  }

  return (
    <div className="min-h-screen bg-stone-100 text-stone-900">
      <nav className="border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-600 text-sm font-bold text-white">
              TG
            </span>
            <div>
              <span className="text-sm font-bold tracking-tight text-stone-900">Twiggy Genie</span>
              <span className="ml-2 rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600">
                Safe AI Ordering
              </span>
            </div>
          </div>

          {session?.user && (
            <div className="flex items-center gap-3 text-xs">
              <span className="hidden text-stone-600 sm:inline">{session.user.email}</span>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="rounded-lg border border-stone-200 px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
              >
                Sign out
              </button>
            </div>
          )}
        </div>
      </nav>

      <main className="mx-auto max-w-7xl px-4 py-5 sm:px-6">
        {isPending ? (
          <div className="mt-16 text-center text-sm text-stone-500">Loading workspace...</div>
        ) : !session?.user ? (
          <AuthCard
            onAuthenticated={() => {
              void refetchSession();
            }}
          />
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_360px]">
            <GenieChat
              onToolActivity={refreshWorkspace}
              cartVersion={cart?.version ?? null}
              cartEmpty={!cart || cart.items.length === 0}
            />
            <CartPanel
              cart={cart}
              profile={profile}
              address={address}
              orders={orders}
              onRefresh={refreshWorkspace}
            />
          </div>
        )}
      </main>
    </div>
  );
}
