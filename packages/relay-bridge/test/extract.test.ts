import { expect, it } from 'vitest';
import { extractRows, isoDate, validateItems } from '../src/data/extract.js';

it('extracts X visibility wrappers with alternate text, author, type and counts', () => {
  const tweet = {
    rest_id: '1823456789012345678',
    legacy: { created_at: 'Sat Dec 12 09:12:00 +0000 2026', full_text: 'Short',
      in_reply_to_status_id_str: '123', favorite_count: 3, retweet_count: 2, reply_count: 1 },
    note_tweet: { note_tweet_results: { result: { text: 'Complete' } } },
    core: { user_results: { result: { legacy: { screen_name: 'example' } } } },
    views: { count: '120' },
  };
  expect(extractRows({ data: [{ item: { tweet_results: { result: { __typename: 'TweetWithVisibilityResults', tweet } } } }] }, {}, 'x_posts'))
    .toEqual([{ key: tweet.rest_id, values: { date: '2026-12-12T09:12:00.000Z', text: 'Complete', author: 'example',
      likes: 3, reposts: 2, replies: 1, views: '120', kind: 'reply' } }]);
});

it('detects records and supports declarative nested items and epoch dates', () => {
  const rows = [{ item_id: 'one', label: 'Long item', stats: { count: 2 }, created_at: 1700000000, csrfToken: 'hidden' }];
  const root = { payload: { pages: [{ rows }] }, meta: { id: 'outside' } };
  expect(extractRows(root)).toEqual([{ key: 'one', weak: true, values: { label: 'Long item', 'stats.count': 2, created_at: '2023-11-14T22:13:20.000Z' } }]);
  expect(extractRows(root, { path: '**.rows.*', key: 'item_id', fields: { title: ['missing', 'label'], count: 'stats.count' } }))
    .toEqual([{ key: 'one', values: { title: 'Long item', count: 2 } }]);
  expect(isoDate('2026-12-12T11:00:00+01:00')).toBe('2026-12-12T10:00:00.000Z');
  // Without a time zone it counts as UTC, wherever this runs.
  expect(['2026-12-01 00:30:00', '2026-12-01T00:30:00', '2026-12-01', 'Dec 01 2026 00:30:00', 'Tue Dec 01 00:30:00 +0100 2026'].map(isoDate))
    .toEqual(['2026-12-01T00:30:00.000Z', '2026-12-01T00:30:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:30:00.000Z', '2026-11-30T23:30:00.000Z']);
  expect(() => validateItems({ fields: { text: ['label', 'session.csrfToken'] } })).toThrow('FIELD_SENSITIVE');
  expect(() => validateItems({ path: '(() => true)()' })).toThrow('INVALID_ITEMS_PATH');
});
