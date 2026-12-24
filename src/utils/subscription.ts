/**
 * Where a cancelled subscription stands (backend `subscription_state`): still paid for,
 * past its end date but still served, or ended, which leaves the account without quota.
 */

import type { AuthFileItem } from '@/types/authFile';
import type { QuotaHistoryRouting } from '@/services/api/quotaHistory';
import { parseTimestampMs } from './timestamp';

const SUBSCRIPTION_STATES = ['ending', 'grace', 'ended'] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

export type CancelledSubscription = { state: SubscriptionState; endsAtMs: number };

/** Longest a provider is taken to serve past the end date (backend `subscriptionGracePeriod`). */
export const SUBSCRIPTION_GRACE_MS = 24 * 60 * 60 * 1000;

export const parseSubscriptionState = (value: unknown): SubscriptionState | null =>
  SUBSCRIPTION_STATES.find((state) => state === value) ?? null;

/**
 * The credential's cancelled subscription, or null while it renews. Backends that do not
 * report the state end it at its end date.
 */
export function cancelledSubscription(
  file: AuthFileItem,
  routing: QuotaHistoryRouting | null | undefined,
  nowMs: number
): CancelledSubscription | null {
  const fromFile = parseTimestampMs(file['subscription_ends_at']);
  const endsAtMs =
    Number.isFinite(fromFile) && fromFile > 0 ? fromFile : (routing?.subscriptionEndsAt ?? null);
  if (endsAtMs === null) return null;
  const state =
    parseSubscriptionState(file['subscription_state']) ?? routing?.subscriptionState ?? null;
  return { state: state ?? (endsAtMs <= nowMs ? 'ended' : 'ending'), endsAtMs };
}
