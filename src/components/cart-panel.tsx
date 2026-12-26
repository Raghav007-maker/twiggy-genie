'use client';

import { useEffect, useState } from 'react';
import { McpTokenCard } from './mcp-token-card';

export interface CartSnapshot {
  id: string;
  version: number;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    openHours: string;
    isOpen: boolean;
    openNow: boolean;
  } | null;
  items: Array<{
    dishId: string;
    name: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
  }>;
  subtotal: number;
  total: number;
  etaMinutes: number | null;
  excludedAllergens: string[];
  effectiveAllergens: string[];
  maxTotal: number | null;
  profileBudget: number | null;
  requiresHighValueConfirm: boolean;
  overProfileBudget: boolean;
  warnings: string[];
}

export interface ProfileSnapshot {
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  allergens: string[];
  city: string;
  budget: number | null;
}

export interface AddressSnapshot {
  id: string;
  label: string;
  city: string;
  line1: string;
}

export interface OrderSummary {
  id: string;
  status: string;
  canCancel: boolean;
  restaurantName: string;
  total: number;
  etaMinutes: number;
  placedAt: string;
}

interface CartPanelProps {
  cart: CartSnapshot | null;
  profile: ProfileSnapshot | null;
  address: AddressSnapshot | null;
  orders: OrderSummary[];
  onRefresh: () => Promise<void>;
}

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'] as const;
const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;

export function CartPanel({ cart, profile, address, orders, onRefresh }: CartPanelProps) {
  const [capInput, setCapInput] = useState('');
  const [editingProfile, setEditingProfile] = useState(false);
  const [diet, setDiet] = useState<ProfileSnapshot['diet']>(profile?.diet ?? 'veg');
  const [city, setCity] = useState(profile?.city ?? 'Bengaluru');
  const [budget, setBudget] = useState(profile?.budget ? String(profile.budget) : '');
  const [allergens, setAllergens] = useState<string[]>(profile?.allergens ?? []);
  const [addressLabel, setAddressLabel] = useState(address?.label ?? 'Home');
  const [addressLine1, setAddressLine1] = useState(address?.line1 ?? '');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  const hasActiveOrders = orders.some(
    (o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED',
  );

  useEffect(() => {
    if (!hasActiveOrders) return;
    const timer = setInterval(() => {
      void onRefresh();
    }, 10_000);
    return () => clearInterval(timer);
  }, [hasActiveOrders, onRefresh]);

  async function mutateJson(url: string, method: string, body?: unknown, key?: string): Promise<boolean> {
    setPanelError(null);
    setBusyKey(key ?? url);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      if (!res.ok) {
        setPanelError(data.error?.message ?? 'Action failed.');
        return false;
      }
      await onRefresh();
      return true;
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Network error. Please retry.');
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  function openProfileEditor() {
    if (!profile) return;
    setDiet(profile.diet);
    setCity(profile.city);
    setBudget(profile.budget !== null ? String(profile.budget) : '');
    setAllergens(profile.allergens);
    if (address) {
      setAddressLabel(address.label);
      setAddressLine1(address.line1);
    }
    setPanelError(null);
    setEditingProfile((prev) => !prev);
  }

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    const budgetTrimmed = budget.trim();
    let parsedBudget: number | null = null;
    if (budgetTrimmed) {
      const n = Number(budgetTrimmed);
      if (!Number.isInteger(n) || n <= 0) {
        setPanelError('Profile budget must be a positive whole rupee amount, or leave blank.');
        return;
      }
      parsedBudget = n;
    }

    const trimmedLine1 = addressLine1.trim();
    const trimmedLabel = addressLabel.trim() || 'Home';
    const cityChanged = profile && city !== profile.city;
    const shouldSendAddress =
      Boolean(trimmedLine1) && !(cityChanged && trimmedLine1 === address?.line1);

    const ok = await mutateJson(
      '/api/profile',
      'PUT',
      {
        diet,
        city,
        allergens,
        budget: parsedBudget,
        ...(shouldSendAddress
          ? { address: { label: trimmedLabel, line1: trimmedLine1 } }
          : {}),
      },
      'save-profile',
    );
    if (ok) {
      setEditingProfile(false);
    }
  }

  return (
    <aside className="flex flex-col gap-4">
      {panelError && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
          {panelError}
        </div>
      )}

      {/* Profile Summary & Quick Editor */}
      <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-stone-900">Preferences</h2>
          <button
            type="button"
            disabled={!profile}
            onClick={openProfileEditor}
            className="text-xs font-medium text-orange-600 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            {editingProfile ? 'Close' : 'Edit'}
          </button>
        </div>

        {!editingProfile && profile && (
          <div className="mt-2.5 space-y-2 text-xs">
            <div className="flex flex-wrap gap-1.5">
              <span className="rounded-full bg-stone-100 px-2.5 py-1 font-medium text-stone-800">
                {profile.city}
              </span>
              <span className="rounded-full bg-emerald-50 px-2.5 py-1 font-medium text-emerald-800 uppercase">
                {profile.diet}
              </span>
              <span className="rounded-full bg-amber-50 px-2.5 py-1 font-medium text-amber-800">
                Budget: {profile.budget !== null ? `₹${profile.budget}` : 'None'}
              </span>
              {profile.allergens.map((a) => (
                <span key={a} className="rounded-full bg-red-50 px-2.5 py-1 font-medium text-red-700">
                  No {a}
                </span>
              ))}
            </div>
            {address && (
              <p className="text-[11px] text-stone-600">
                <span className="font-semibold text-stone-700">{address.label}:</span>{' '}
                {address.line1}
              </p>
            )}
          </div>
        )}

        {editingProfile && (
          <form onSubmit={saveProfile} className="mt-3 space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="font-medium text-stone-700">City</span>
                <select
                  id="profile-city"
                  name="city"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-stone-900"
                >
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="font-medium text-stone-700">Diet</span>
                <select
                  id="profile-diet"
                  name="diet"
                  value={diet}
                  onChange={(e) => setDiet(e.target.value as ProfileSnapshot['diet'])}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-stone-900"
                >
                  {DIETS.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid grid-cols-[90px_1fr] gap-2">
              <label className="block">
                <span className="font-medium text-stone-700">Label</span>
                <input
                  id="profile-address-label"
                  name="addressLabel"
                  type="text"
                  maxLength={40}
                  value={addressLabel}
                  onChange={(e) => setAddressLabel(e.target.value)}
                  placeholder="Home"
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-stone-900"
                />
              </label>
              <label className="block">
                <span className="font-medium text-stone-700">Delivery Address</span>
                <input
                  id="profile-address-line1"
                  name="addressLine1"
                  type="text"
                  maxLength={200}
                  value={addressLine1}
                  onChange={(e) => setAddressLine1(e.target.value)}
                  placeholder="Street / landmark"
                  className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-stone-900"
                />
              </label>
            </div>

            <label className="block">
              <span className="font-medium text-stone-700">Profile Budget (₹, optional)</span>
              <input
                id="profile-budget"
                name="budget"
                type="number"
                min={1}
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                placeholder="No budget"
                className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-stone-900"
              />
            </label>

            <div>
              <span className="font-medium text-stone-700">Allergens</span>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {ALLERGENS.map((item) => {
                  const active = allergens.includes(item);
                  return (
                    <button
                      key={item}
                      type="button"
                      onClick={() =>
                        setAllergens((prev) =>
                          prev.includes(item) ? prev.filter((x) => x !== item) : [...prev, item],
                        )
                      }
                      className={`rounded-full border px-2 py-0.5 font-medium transition ${
                        active
                          ? 'border-red-300 bg-red-50 text-red-700'
                          : 'border-stone-200 bg-white text-stone-600'
                      }`}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              type="submit"
              disabled={busyKey === 'save-profile'}
              className="w-full rounded-lg bg-stone-900 px-3 py-1.5 font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
            >
              {busyKey === 'save-profile' ? 'Saving...' : 'Save Preferences'}
            </button>
          </form>
        )}
      </section>

      {/* Live Cart */}
      <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-stone-900">Live Cart</h2>
          {cart && (cart.items.length > 0 || cart.maxTotal !== null || cart.excludedAllergens.length > 0) && (
            <button
              type="button"
              disabled={busyKey === 'clear-cart'}
              onClick={() => void mutateJson('/api/cart', 'DELETE', undefined, 'clear-cart')}
              className="text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
            >
              Clear cart
            </button>
          )}
        </div>

        {!cart || cart.items.length === 0 ? (
          <p className="mt-3 text-xs text-stone-500">
            Your cart is empty. Ask Genie what you feel like eating!
          </p>
        ) : (
          <div className="mt-3 space-y-3">
            {cart.restaurant && (
              <div className="rounded-lg bg-stone-50 px-3 py-2">
                <p className="text-xs font-semibold text-stone-900">{cart.restaurant.name}</p>
                <p className="text-[11px] text-stone-500">
                  {cart.restaurant.cuisine} • {cart.restaurant.city}
                  {cart.etaMinutes !== null ? ` • ~${cart.etaMinutes} min` : ''}
                </p>
              </div>
            )}

            <ul className="divide-y divide-stone-100">
              {cart.items.map((item) => (
                <li key={item.dishId} className="flex items-center justify-between gap-2 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-stone-900">{item.name}</p>
                    <p className="text-[11px] text-stone-500">₹{item.unitPrice} each</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={`Decrease ${item.name}`}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void mutateJson(
                          '/api/cart/items',
                          'POST',
                          { dishId: item.dishId, quantity: item.quantity - 1, mode: 'set' },
                          `dec-${item.dishId}`,
                        )
                      }
                      className="h-6 w-6 rounded border border-stone-200 text-stone-700 hover:bg-stone-50"
                    >
                      -
                    </button>
                    <span className="w-5 text-center font-semibold text-stone-900">{item.quantity}</span>
                    <button
                      type="button"
                      aria-label={`Increase ${item.name}`}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void mutateJson(
                          '/api/cart/items',
                          'POST',
                          { dishId: item.dishId, quantity: item.quantity + 1, mode: 'set' },
                          `inc-${item.dishId}`,
                        )
                      }
                      className="h-6 w-6 rounded border border-stone-200 text-stone-700 hover:bg-stone-50"
                    >
                      +
                    </button>
                  </div>
                  <span className="w-12 text-right font-semibold text-stone-900">₹{item.lineTotal}</span>
                </li>
              ))}
            </ul>

            <div className="border-t border-stone-100 pt-2 text-xs">
              <div className="flex justify-between text-stone-600">
                <span>Delivery &amp; Tax</span>
                <span>₹0</span>
              </div>
              <div className="mt-1 flex justify-between text-sm font-bold text-stone-900">
                <span>Total</span>
                <span>₹{cart.total}</span>
              </div>
            </div>
          </div>
        )}

        {/* Active Cart Limits + UI-only Cap Controls */}
        {cart && (
          <div className="mt-3 space-y-2 border-t border-stone-100 pt-3">
            {cart.excludedAllergens.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[11px]">
                <span className="font-medium text-stone-600">Session exclusions:</span>
                {cart.excludedAllergens.map((a) => (
                  <span key={a} className="rounded-full bg-red-50 px-2 py-0.5 font-medium text-red-700">
                    {a}
                  </span>
                ))}
              </div>
            )}

            <div className="rounded-lg bg-stone-50 p-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium text-stone-700">
                  Hard spending cap: {cart.maxTotal !== null ? `₹${cart.maxTotal}` : 'None'}
                </span>
                {cart.maxTotal !== null && (
                  <button
                    type="button"
                    disabled={busyKey === 'clear-cap'}
                    onClick={() =>
                      void mutateJson('/api/cart/cap', 'PATCH', { maxTotal: null }, 'clear-cap')
                    }
                    className="font-semibold text-orange-600 hover:underline disabled:opacity-50"
                  >
                    Remove cap
                  </button>
                )}
              </div>

              <div className="mt-2 flex gap-1.5">
                <input
                  id="cart-cap-input"
                  name="capInput"
                  type="number"
                  min={1}
                  value={capInput}
                  onChange={(e) => setCapInput(e.target.value)}
                  placeholder="Raise cap (₹)"
                  className="w-full rounded border border-stone-300 bg-white px-2 py-1 text-xs text-stone-900"
                />
                <button
                  type="button"
                  disabled={busyKey === 'raise-cap' || !capInput.trim()}
                  onClick={() => {
                    const n = Number(capInput.trim());
                    if (!Number.isInteger(n) || n <= 0) {
                      setPanelError('Spending cap must be a positive whole rupee amount.');
                      return;
                    }
                    void mutateJson('/api/cart/cap', 'PATCH', { maxTotal: n }, 'raise-cap');
                    setCapInput('');
                  }}
                  className="shrink-0 rounded bg-stone-900 px-2.5 py-1 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                >
                  Set Cap
                </button>
              </div>
            </div>

            {cart.warnings.map((w) => (
              <p key={w} className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-800">
                {w}
              </p>
            ))}
          </div>
        )}
      </section>

      {/* Recent Orders */}
      <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs">
        <h2 className="text-sm font-semibold text-stone-900">Recent Orders</h2>
        {orders.length === 0 ? (
          <p className="mt-2 text-xs text-stone-500">No orders placed yet.</p>
        ) : (
          <ul className="mt-2.5 space-y-2">
            {orders.slice(0, 5).map((o) => (
              <li key={o.id} className="rounded-lg border border-stone-100 bg-stone-50 p-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold text-stone-900">{o.restaurantName}</span>
                  <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[10px] font-bold text-orange-800">
                    {o.status}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-stone-600">
                  <span>
                    ₹{o.total} • ~{o.etaMinutes} min
                  </span>
                  {o.canCancel && (
                    <button
                      type="button"
                      disabled={busyKey === `cancel-${o.id}`}
                      onClick={() =>
                        void mutateJson(`/api/orders/${o.id}/cancel`, 'POST', undefined, `cancel-${o.id}`)
                      }
                      className="font-semibold text-red-600 hover:underline disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <McpTokenCard />
    </aside>
  );
}
