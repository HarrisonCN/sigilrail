import { expect, it } from 'vitest';
import { diffConfigs, formatDiff, REDACTED, redactDiffDisplay } from '../src/config/diff.js';
import { validateConfig } from '../src/config/loader.js';
import { diffAgainst } from '../src/gateway/admin.js';

function fixture(side: string) {
  return validateConfig({
    version: 13, servers: [],
    auth: { strategy: 'jwt', jwtSecret: 'fixture-only-' + side, jwt: { issuer: 'local-fixture' } },
    costs: { budgets: [{ name: 'daily', period: 'day', limit: 3, webhook: 'https://hooks.invalid/fixture-only-' + side }] },
    features: { realtimeBudgets: { budgets: [{
      name: 'rolling', metric: 'cost', limit: 2, webhook: 'https://hooks.invalid/notify?signature=fixture-only-' + side,
    }] } },
  });
}

it('compares original values, then masks both sides of local and schema-form diffs', () => {
  const before = fixture('a'), after = fixture('b');
  const originals = structuredClone([before, after]);
  for (const changes of [diffConfigs(before, after), diffAgainst(before, after)]) {
    expect(changes).toHaveLength(3);
    expect(changes.every(change => change.change === 'changed')).toBe(true);
    expect(changes.find(change => change.path === 'auth')).toMatchObject({
      before: { jwtSecret: REDACTED }, after: { jwtSecret: REDACTED, jwt: { issuer: 'local-fixture' } },
    });
    expect(changes.find(change => change.path === 'costs')).toMatchObject({
      after: { budgets: [{ name: 'daily', limit: 3, webhook: REDACTED }] },
    });
    expect(JSON.stringify(changes)).not.toContain('fixture-only-');
    expect(formatDiff(changes)).not.toContain('fixture-only-');
  }
  expect(JSON.stringify(diffConfigs({}, before))).not.toContain('fixture-only-');
  expect(JSON.stringify(diffConfigs(after, {}))).not.toContain('fixture-only-');
  expect([before, after]).toEqual(originals);
  expect(diffConfigs(before, before)).toEqual([]);
  expect(diffConfigs(before, after, { redact: false }).find(change => change.path === 'costs')?.after).toEqual(after.costs);
});

it('can mask an older peer’s display payload again without losing public metadata', () => {
  const response = {
    applied: false, dryRun: true,
    changes: [{ path: 'costs', restart: true, after: {
      webhook: 'https://hooks.invalid/fixture-only-endpoint',
      url: 'https://public.invalid/docs?region=eu', webhookEnabled: true,
      limits: [1, 2], webhookSecret: REDACTED,
    } }],
  };
  const display = redactDiffDisplay(response);
  expect(display.changes[0]?.after.webhook).toBe(REDACTED);
  expect(display).toEqual({ ...response, changes: [{ ...response.changes[0], after: { ...response.changes[0]?.after, webhook: REDACTED } }] });
  expect(redactDiffDisplay(display)).toEqual(display);
  expect(response.changes[0]?.after.webhook).toContain('fixture-only-');
});
