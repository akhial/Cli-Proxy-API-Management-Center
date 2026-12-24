/**
 * Builds forecast pools from recorded history and the current credential list.
 * Only enabled credentials that still exist and have samples join a pool.
 */

import type { AuthFileItem } from '@/types';
import type { QuotaHistory, QuotaHistoryAccount } from '@/services/api/quotaHistory';
import { normalizeAuthIndex } from '@/utils/authIndex';
import { cancelledSubscription, SUBSCRIPTION_GRACE_MS } from '@/utils/subscription';
import { maskEmails } from '../emailMask';
import type { QuotaFileEntry } from '../logic';
import type { ForecastAccountInput, PoolForecast } from './model';
import { planWeightKey } from './prefs';

/** Providers whose quota the backend collector records; Antigravity is its Gemini pool. */
export const FORECAST_PROVIDERS = ['claude', 'codex', 'antigravity'] as const;
export type ForecastProvider = (typeof FORECAST_PROVIDERS)[number];

/** The pool tracks each account's weekly window. */
export const FORECAST_WINDOW_ID = 'seven_day';
/** Recorded 5-hour session window; dropped on plans exempt from it. */
const SESSION_HISTORY_WINDOW_ID = 'five_hour';

export type PoolPlan = {
  key: string;
  plan: string;
  weight: number;
  /** Weight used when none is set in the preferences. */
  defaultWeight: number;
  count: number;
};

/**
 * Weekly quota of one account, in baseline ($20-tier) weeks, per recorded plan:
 * - Claude: Pro 1, Max (5x) 5, Ultra (20x) 10.
 * - Codex: Plus/Team 1, Pro 100 (prolite) 5, Pro 200 (pro) 10, Pro 500 (promax) 25.
 */
export const PLAN_WEEKLY_UNITS: Partial<Record<string, Record<string, number>>> = {
  claude: { pro: 1, max5: 5, max20: 10 },
  codex: {
    plus: 1,
    team: 1,
    prolite: 5,
    'pro-lite': 5,
    pro_lite: 5,
    pro: 10,
    promax: 25,
    'pro-max': 25,
    pro_max: 25,
  },
};

/**
 * The largest known active plan counts as 1, up to Pro 200 for Codex. This keeps
 * Pro 500 at 250% even on its own, while a Plus-only pool still starts at 100%.
 * Past plans use the same scale without moving it. Unknown plans count as 1.
 */
export const defaultPlanWeights = (
  provider: string,
  plans: string[],
  pastPlans: string[] = []
): Map<string, number> => {
  const units = PLAN_WEEKLY_UNITS[provider] ?? {};
  const known = plans.map((plan) => units[plan]).filter((value) => value !== undefined);
  const largest = known.length > 0 ? Math.max(...known) : 1;
  const reference = provider === 'codex' ? Math.min(largest, units.pro) : largest;
  return new Map(
    [...pastPlans, ...plans].map((plan) => [plan, units[plan] ? units[plan] / reference : 1])
  );
};

export type ForecastPool = {
  provider: ForecastProvider;
  accounts: ForecastAccountInput[];
  plans: PoolPlan[];
  /** Enabled credentials of this provider without recorded samples yet. */
  unrecordedCount: number;
};

/** What the accounts list shows of a pool beside its provider name. */
export type PoolSummary = {
  /** Pool percent left now, and the pool's full size. */
  remaining: number;
  capacity: number;
  /** The next projected reset and the pool percent it returns. */
  nextReset: { t: number; amount: number } | null;
};

/** Headline figures of each pool that has recorded accounts, by provider. */
export const summarizePools = (
  forecasts: { pool: ForecastPool; forecast: PoolForecast }[]
): Record<string, PoolSummary> =>
  Object.fromEntries(
    forecasts
      .filter(({ pool }) => pool.accounts.length > 0)
      .map(({ pool, forecast }) => [
        pool.provider,
        {
          remaining: forecast.remaining,
          capacity: forecast.capacity,
          nextReset: forecast.nextReset
            ? { t: forecast.nextReset.t, amount: forecast.nextReset.amount }
            : null,
        },
      ])
  );

const isEmail = (value: string) => /@/.test(value);

const matchesFile = (account: QuotaHistoryAccount, file: AuthFileItem): boolean => {
  const name = String(file.name ?? '');
  const id = String(file.id ?? '');
  const authIndex = normalizeAuthIndex(file['auth_index'] ?? file.authIndex);
  return (
    (account.fileName !== '' && account.fileName === name) ||
    (account.authId !== '' && (account.authId === name || account.authId === id)) ||
    (account.authIndex !== '' && authIndex !== null && account.authIndex === authIndex)
  );
};

/**
 * Display name for charts: the account email, masked while emails are hidden.
 * A non-email label wins; the file name is the last resort.
 */
export const accountDisplayName = (
  account: QuotaHistoryAccount,
  file: AuthFileItem,
  showEmails: boolean
): string => {
  const email = account.email || String(file.email ?? '');
  const label = account.label || String(file.label ?? '');
  if (label && !isEmail(label)) return label;
  const name = email || String(file.name ?? account.authId);
  return showEmails ? name : maskEmails(name, email);
};

/** Whether any enabled forecast credential lacks recorded weekly samples in `history`. */
export const hasUnrecordedForecastAccount = (
  history: QuotaHistory,
  files: readonly { provider: string; file: AuthFileItem }[]
): boolean =>
  files.some(({ provider, file }) => {
    if (file.disabled) return false;
    // Nothing is recorded, nor missing, once a subscription has ended.
    if (cancelledSubscription(file, null, history.now ?? Date.now())?.state === 'ended')
      return false;
    if (!(FORECAST_PROVIDERS as readonly string[]).includes(provider)) return false;
    const account = history.accounts.find(
      (candidate) => candidate.provider === provider && matchesFile(candidate, file)
    );
    const window = account?.windows.find((candidate) => candidate.id === FORECAST_WINDOW_ID);
    return !account || !window || window.points.length === 0;
  });

/** `entries` are the page's classified quota files (disabled ones already removed). */
export function buildForecastPools(
  history: QuotaHistory | null,
  entries: QuotaFileEntry[],
  options: {
    planWeights: Record<string, number>;
    showEmails: boolean;
  }
): ForecastPool[] {
  const accounts = history?.accounts ?? [];
  return FORECAST_PROVIDERS.map((provider) => {
    const providerFiles = entries
      .filter((entry) => entry.type === provider)
      .map((entry) => entry.file)
      .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
    const plans = new Map<string, PoolPlan>();
    const inputs: ForecastAccountInput[] = [];
    let unrecordedCount = 0;

    const recorded = providerFiles.flatMap((file) => {
      const account = accounts.find(
        (candidate) => candidate.provider === provider && matchesFile(candidate, file)
      );
      const window = account?.windows.find((candidate) => candidate.id === FORECAST_WINDOW_ID);
      const subscription = cancelledSubscription(
        file,
        account?.routing,
        history?.now ?? Date.now()
      );
      const ended = subscription?.state === 'ended';
      if (!account || !window || window.points.length === 0) {
        if (!ended) unrecordedCount += 1;
        return [];
      }
      return [{ file, account, window, subscription, ended }];
    });
    const defaults = defaultPlanWeights(
      provider,
      recorded.filter(({ ended }) => !ended).map(({ account }) => account.plan),
      recorded.flatMap(({ account, ended }) => [
        ...(ended ? [account.plan] : []),
        ...(account.plans ?? []).map((change) => change.plan),
      ])
    );
    const weightOf = (plan: string) =>
      options.planWeights[planWeightKey(provider, plan)] ?? defaults.get(plan) ?? 1;

    recorded.forEach(({ file, account, window, subscription, ended }) => {
      const key = planWeightKey(provider, account.plan);
      const defaultWeight = defaults.get(account.plan) ?? 1;
      const weight = weightOf(account.plan);
      const plan = plans.get(key) ?? {
        key,
        plan: account.plan,
        weight,
        defaultWeight,
        count: 0,
      };
      // An ended account only adds its history to the chart.
      if (!ended) {
        plan.count += 1;
        plans.set(key, plan);
      }
      inputs.push({
        key: String(file.name ?? account.authId),
        name: accountDisplayName(account, file, options.showEmails),
        weight,
        // Samples taken under an earlier plan count with that plan's weight, up to
        // the first sample of the next plan.
        earlierWeights: (account.plans ?? []).slice(1).map((next, index) => ({
          until: next.t,
          weight: weightOf((account.plans ?? [])[index].plan),
        })),
        periodMs: window.periodSeconds ? window.periodSeconds * 1000 : 7 * 24 * 60 * 60 * 1000,
        samples: window.points,
        sessionLimited:
          account.routing?.sessionLimited ??
          account.windows.some(
            (candidate) =>
              candidate.id === SESSION_HISTORY_WINDOW_ID &&
              candidate.points.length > 0 &&
              candidate.droppedAt === null
          ),
        sessionShare: account.routing?.sessionShare ?? null,
        // While the provider still serves it, the account counts until the grace period is over.
        subscriptionEndsAt:
          subscription === null
            ? null
            : subscription.endsAtMs + (subscription.state === 'grace' ? SUBSCRIPTION_GRACE_MS : 0),
      });
    });

    return { provider, accounts: inputs, plans: Array.from(plans.values()), unrecordedCount };
  });
}
