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
console.log('timeline: all passed');
{
  const q2 = T.sortedQueue({ a: { order: 1, source: 'youtube' }, t: { order: 2, source: 'tidal' } });
  const a = T.advance(T.startItem('a', 0), q2, 'a', 100000);
  assert.equal(a.itemId, 't'); assert.equal(a.at, 100000 + T.TIDAL_LEAD_MS, 'TIDAL gets a longer lead');
  console.log('timeline lead: passed');
}
