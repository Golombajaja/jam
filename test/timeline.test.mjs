import assert from 'node:assert/strict';
import * as T from '../docs/js/timeline.js';
const q = T.sortedQueue({ b: { order: 2 }, a: { order: 1 }, c: { order: 3, unplayable: true }, d: { order: 4 } });
assert.deepEqual(q.map((x) => x.id), ['a', 'b', 'c', 'd']);
assert.equal(T.nextItem(q, 'a').id, 'b');
assert.equal(T.nextItem(q, 'b').id, 'd', 'skips unplayable');
assert.equal(T.nextItem(q, 'd'), null);
assert.equal(T.nextItem(q, 'zz').id, 'a');
assert.equal(T.prevItem(q, 'd').id, 'b');
assert.equal(T.orderAfterCurrent(q, 'a'), 1.5);
assert.equal(T.orderAfterCurrent(q, 'd'), 5);
assert.equal(T.orderAtEnd(q), 5);
assert.equal(T.orderAtEnd([]), 1);
// timeline
let pb = T.startItem('a', 1000, 0);
assert.equal(pb.at, 1000 + T.START_LEAD_MS);
assert.equal(T.expectedPosition(pb, 1000), -T.START_LEAD_MS, 'countdown before start');
assert.equal(T.expectedPosition(pb, 1000 + T.START_LEAD_MS + 5000), 5000);
const paused = T.pause(pb, 1000 + T.START_LEAD_MS + 5000);
assert.equal(paused.playing, false); assert.equal(paused.positionMs, 5000);
assert.equal(T.expectedPosition(paused, 999999), 5000);
assert.equal(T.pause(paused, 1), null, 'pause twice is a no-op');
const resumed = T.play(paused, 20000);
assert.equal(T.expectedPosition(resumed, 20300), 5000);
assert.equal(T.expectedPosition(resumed, 21300), 6000);
const sk = T.seek(resumed, 60000, 30000);
assert.equal(T.expectedPosition(sk, 30300), 60000);
// advance guard
const adv = T.advance(sk, q, 'a', 40000);
assert.equal(adv.itemId, 'b'); assert.equal(adv.rev, sk.rev + 1);
assert.equal(T.advance(adv, q, 'a', 40000), null, 'stale advance ignored');
const end = T.advance(T.startItem('d', 0), q, 'd', 50000);
assert.equal(end.ended, true); assert.equal(end.playing, false);
// previous
const late = T.startItem('b', 0); // at 1500
assert.equal(T.previous(late, q, 1500 + 10000).itemId, 'b', 'restart when late');
assert.equal(T.previous(late, q, 1500 + 10000).positionMs, 0);
assert.equal(T.previous(late, q, 1500 + 1000).itemId, 'a', 'go back when early');
{
  // orderAt: moving songs to any position
  const q = [{ id: 'a', order: 1 }, { id: 'b', order: 2 }, { id: 'c', order: 3 }];
  assert.equal(T.orderAt(q, 0), 0, 'top');
  assert.equal(T.orderAt(q, 1), 1.5, 'between a and b');
  assert.equal(T.orderAt(q, 3), 4, 'end');
  assert.equal(T.orderAt(q, 99), 4, 'past the end is clamped');
  assert.equal(T.orderAt(q, -5), 0, 'before the top is clamped');
  assert.equal(T.orderAt([], 0), 1, 'empty queue');
  // a song moved again and again between the same two neighbours: eventually no room, null
  let lo = { order: 1 }; const hi = { order: 2 }; let n = 0; let o;
  while ((o = T.orderAt([lo, hi], 1)) !== null && n < 200) { lo = { order: o }; n++; }
  assert.ok(o === null && n > 20, `asks for renumbering after ${n} moves`);
  console.log('timeline orderAt: passed');
}
console.log('timeline: all passed');
{
  const q2 = T.sortedQueue({ a: { order: 1, source: 'youtube' }, t: { order: 2, source: 'tidal' } });
  const a = T.advance(T.startItem('a', 0), q2, 'a', 100000);
  assert.equal(a.itemId, 't'); assert.equal(a.at, 100000 + T.START_LEAD_MS, 'TIDAL starts like every other song, without a long countdown');
  console.log('timeline lead: passed');
}
{
  // catch-up: three 10 s songs; everyone was away for 25 s after song 1 started
  const q3 = T.sortedQueue({ a: { order: 1, durationMs: 10000 }, b: { order: 2, durationMs: 10000 }, c: { order: 3, durationMs: 10000 } });
  let p = T.startItem('a', 0); // at 1500
  const now = 1500 + 25000;
  p = T.advance(p, q3, 'a', now);
  assert.equal(p.itemId, 'b'); assert.equal(p.at, 11500, 'b began when a ended');
  p = T.advance(p, q3, 'b', now);
  assert.equal(p.itemId, 'c'); assert.equal(p.at, 21500);
  assert.equal(T.expectedPosition(p, now), 5000, 'c is 5 s in, like the Spotify apps');
  // on-time advance still uses the start lead
  const onTime = T.advance(T.startItem('a', 0), q3, 'a', 11500 + 500);
  assert.equal(onTime.at, 12000 + T.START_LEAD_MS);
  console.log('timeline catch-up: passed');
}
{
  // a song that plays to its end: the next one begins exactly then, whoever notices it and when
  const q4 = T.sortedQueue({ a: { order: 1, durationMs: 11000 }, b: { order: 2 }, c: { order: 3 } });
  const pb4 = T.startItem('a', 0); // at 1500
  for (const now of [11200, 11900, 13500]) {
    const n = T.advance(pb4, q4, 'a', now, 'me', 10400);
    assert.equal(n.itemId, 'b'); assert.equal(n.at, 11900);
  }
  const sought = T.seek(pb4, 8000, 5000); // at 5300
  assert.equal(T.advance(sought, q4, 'a', 7000, 'me', 10400).at, 7700, 'after a seek');
  assert.equal(T.advance(pb4, T.sortedQueue({ a: { order: 1 } }), 'a', 11900, 'me', 10400).ended, true);
  assert.equal(T.skipUnplayable(pb4, q4, 'a', 2000, 'me').at, 2000 + T.SKIP_LEAD_MS);
  console.log('timeline gapless: passed');
}
