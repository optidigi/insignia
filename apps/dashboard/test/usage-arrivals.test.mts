import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageArrivals } from '../scripts/usage-arrivals.mts';

test('compares the list in the contracts with what arrived, and shows nothing that a stranger made up', async () => {
  const asked: string[] = [];
  const text = (
    await usageArrivals(async (project, query) => {
      asked.push(query);
      if (query.includes('count()'))
        return project === 'app'
          ? [
              ['theme_status_seen', 3, '2027-01-01 20:00 UTC'],
              ['designer_day_counted', 1, '2027-01-02 00:10 UTC'],
              ['old_event', 1, '2026-12-01 10:00 UTC'],
            ]
          : [['<b>jan@example.com</b>', 1, '2027-01-01 20:00 UTC']];
      return project === 'app'
        ? [
            ['theme_status_seen', 'status', 'active'],
            ['theme_status_seen', 'status', 'gone'],
            ['designer_day_counted', 'opened', '9'],
            ['designer_day_counted', 'left', '0'],
          ]
        : [];
    }, '2027-01-01T20:00:00Z')
  ).join('\n');
  const [app = '', website = ''] = text.split('WEBSITE');
  assert.match(app, /Arrived:\n {2}theme_status_seen: 3, last 2027-01-01 20:00 UTC\n/);
  assert.match(app, /Never arrived:\n {2}screen_opened\n/);
  assert.match(app, / {2}theme_status_seen status: available, unavailable, unknown\n/);
  assert.match(app, / {2}designer_day_counted, above 0: reached_quantities, .*\bleft, /);
  assert.match(app, /not on our list:\n {2}old_event\n {2}theme_status_seen status: gone\n/);
  assert.match(app, / {2}site_button_pressed\n/);
  assert.match(website, / {2}web_button_pressed\n/);
  assert.match(website, /not on our list:\n {2}1 more, not shown\n/);
  assert.doesNotMatch(text, /jan@|can be missing/);
  assert.ok(asked.every((query) => query.includes("toDateTime('2027-01-01T20:00:00Z')") && /limit \d+$/.test(query)));
  const many = await usageArrivals(async (_, query) =>
    query.includes('count()') ? [] : Array(10_000).fill(['screen_opened', 'screen', 'home']),
  );
  assert.match(many.join('\n'), /some that arrived can be missing/);
  await assert.rejects(
    usageArrivals(async () => [], "2027' or 1"),
    /Give a time/,
  );
});
