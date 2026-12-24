import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n/index';
import { buildPoolForecast, valueAt } from '@/features/quota/forecast/model';
import { buildForecastPools, hasUnrecordedForecastAccount } from '@/features/quota/forecast/pools';
import type { QuotaFileEntry } from '@/features/quota/logic';
import { resolveRoute } from '@/features/routing/logic';
import type { QuotaHistory, QuotaHistoryAccount } from '@/services/api/quotaHistory';
import { buildRoutingBoard } from '@/services/api/routing';
import type { AuthFileItem } from '@/types';
import { cancelledSubscription } from '@/utils/subscription';

// Quota rows check at load that their stylesheet has every class.
mock.module('@/features/quota/components/QuotaBody.module.scss', () => ({
  default: new Proxy({}, { get: (_, key) => (typeof key === 'string' ? key : undefined) }),
}));
const { AccountsTable } = await import('@/features/quota/accounts/AccountsTable');

const H = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 24, 14);
const iso = (t: number) => new Date(t).toISOString();

const file = (name: string, extra: Partial<AuthFileItem> = {}): AuthFileItem => ({
  name: `${name}.json`,
  type: 'claude',
  email: `${name}@x.com`,
  ...extra,
});

const recorded = (
  name: string,
  points: [number, number, number][],
  deadline: number | null
): QuotaHistoryAccount => ({
  authId: `${name}.json`,
  authIndex: '',
  fileName: `${name}.json`,
  provider: 'claude',
  label: '',
  email: `${name}@x.com`,
  plan: 'max20',
  windows: [
    {
      id: 'seven_day',
      periodSeconds: 604800,
      points: points.map(([t, used, resetAt]) => ({ t, used, resetAt })),
      droppedAt: null,
    },
  ],
  routing: {
    deadline,
    sessionLimited: false,
    sessionShare: null,
    drain: null,
    subscriptionEndsAt: null,
  },
});

// Dec 24, 2026: the account's subscription ended on the 18th with its week used up, and the
// window it was in would have reset two hours ago.
const ENDED_AT = Date.UTC(2026, 11, 18);
const LAST_SAMPLE = ENDED_AT + 14 * H;
const ended = file('ended', {
  subscription_ends_at: iso(ENDED_AT),
  subscription_state: 'ended',
});
const paid = file('paid', {
  subscription_ends_at: iso(NOW + 12 * 24 * H),
  subscription_state: 'ending',
});
const files = [ended, paid];
const entries = files.map((item) => ({ file: item, type: 'claude' })) as QuotaFileEntry[];
const history: QuotaHistory = {
  enabled: true,
  now: NOW,
  pollIntervalSeconds: 600,
  accounts: [
    recorded(
      'ended',
      [
        [ENDED_AT - 24 * H, 40, NOW - 2 * H],
        [LAST_SAMPLE, 60, NOW - 2 * H],
      ],
      ENDED_AT
    ),
    recorded(
      'paid',
      [
        [NOW - 8 * H, 9, NOW + 103 * H],
        [NOW, 73, NOW + 103 * H],
      ],
      NOW + 17 * H
    ),
  ],
};

const forecastAt = (credentials: QuotaFileEntry[]) => {
  const pool = buildForecastPools(history, credentials, { planWeights: {}, showEmails: true })[0];
  const forecast = buildPoolForecast(pool.accounts, {
    now: NOW,
    from: ENDED_AT - 48 * H,
    to: NOW + 7 * 24 * H,
    burnWindowHours: 1,
    futureUsage: 'same',
    horizon: NOW + 14 * 24 * H,
    weeklyResetRouting: true,
  });
  return { pool, forecast };
};

describe('cancelled subscriptions', () => {
  let language = '';
  beforeAll(() => {
    language = i18n.language;
    return i18n.changeLanguage('en');
  });
  afterAll(() => i18n.changeLanguage(language));

  test('read the backend state, or the end date on backends without it', () => {
    const at = (extra: Partial<AuthFileItem>) =>
      cancelledSubscription(file('a', extra), null, NOW)?.state ?? null;
    expect(at({})).toBeNull();
    expect(at({ subscription_ends_at: iso(NOW + H) })).toBe('ending');
    expect(at({ subscription_ends_at: iso(NOW - H) })).toBe('ended');
    expect(at({ subscription_ends_at: iso(NOW - H), subscription_state: 'grace' })).toBe('grace');
  });

  test('leave the chart when they end, so the recorded line meets the projection', () => {
    const { pool, forecast } = forecastAt(entries);
    expect(forecast.remaining).toBeCloseTo(27);
    expect(forecast.capacity).toBe(100);
    expect(forecast.activeCount).toBe(1);
    expect(pool.plans.map((plan) => plan.count)).toEqual([1]);
    expect(valueAt(forecast.recorded, NOW)).toBeCloseTo(forecast.projected[0].v);
    // Its history stays until the provider's last reading, and the passed reset adds nothing.
    expect(valueAt(forecast.recorded, LAST_SAMPLE, 'pre')).toBeCloseTo(91 + 40);
    expect(valueAt(forecast.recorded, LAST_SAMPLE)).toBeCloseTo(91);
    expect(forecast.recordedResets).toEqual([]);
  });

  test('count in the pool while the provider still serves them', () => {
    const grace = { ...paid, subscription_ends_at: iso(NOW - H), subscription_state: 'grace' };
    const { forecast } = forecastAt([{ file: grace, type: 'claude' } as QuotaFileEntry]);
    expect(forecast.remaining).toBeCloseTo(27);
    expect(forecast.activeCount).toBe(1);
  });

  test('do not trigger a search for missing samples once ended', () => {
    const empty = { ...history, accounts: [] };
    expect(hasUnrecordedForecastAccount(empty, [{ provider: 'claude', file: ended }])).toBe(false);
    expect(hasUnrecordedForecastAccount(empty, [{ provider: 'claude', file: paid }])).toBe(true);
  });

  test('show as ended in the accounts list, and leave Priority to a paid account', () => {
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      const markup = renderToStaticMarkup(
        createElement(AccountsTable, {
          entries,
          quotaFor: () => undefined,
          nameFor: (entry: QuotaFileEntry) => entry.file.name,
          history,
          priorityRouting: true,
          resolvedTheme: 'dark',
          canUseActions: true,
          resettingName: null,
          onRefresh: () => {},
          onReset: () => {},
        })
      );
      const [, endedRow, paidRow] = markup.split('role="listitem"');
      expect(endedRow).toContain('Subscription ended Dec 1');
      expect(endedRow).not.toContain('% left');
      expect(endedRow).not.toContain('Priority');
      expect(paidRow).toContain('Priority');
      expect(paidRow).toContain('27% left');
      expect(paidRow).toContain('ends Jan 5');
    } finally {
      Date.now = realNow;
    }
  });

  test('never serve on the routing board', () => {
    const board = buildRoutingBoard({}, files);
    const preview = resolveRoute(
      board,
      {
        tiers: [{ id: 't', priority: 0, memberKeys: board.members.map((member) => member.key) }],
        weights: {},
        settings: board.settings,
      } as unknown as Parameters<typeof resolveRoute>[1],
      {} as Parameters<typeof resolveRoute>[2],
      null,
      NOW
    );
    expect(preview.tiers[0].members.map((member) => member.state)).toEqual(['ended', 'serving']);
  });
});
