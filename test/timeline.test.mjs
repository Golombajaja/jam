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
  // looping: button order, using up a "once", and only one repeat per end of the song
  assert.deepEqual([null, 'once', 'forever'].map(T.nextLoop), ['once', 'forever', null]);
  const q4 = T.sortedQueue({ a: { order: 1, durationMs: 10000 }, b: { order: 2, durationMs: 10000 }, x: { order: 3 } });
  const step = (pb, out) => T.carryLoops(pb, out);
  const start = T.startItem('a', 0, 4); // plays from 1500 to 11500
  assert.equal(T.setLoop(null, 'a', 'once'), null);
  assert.equal(T.setLoop(start, 'a', null), null, 'already off');
  const once = step(start, T.setLoop(start, 'a', 'once'));
  assert.deepEqual([once.loops, once.rev, once.at], [{ a: 'once' }, start.rev, start.at], 'playback goes on undisturbed');
  const again = step(once, T.songEnded(once, q4, 'a', once.rev, 11600, 'me'));
  assert.deepEqual([again.itemId, again.at, again.positionMs, again.round, again.loops], ['a', 11600 + T.START_LEAD_MS, 0, 1, undefined]);
  assert.equal(T.songEnded(again, q4, 'a', once.rev, 11650, 'other'), null, 'a second phone reporting the same end changes nothing');
  assert.equal(T.justStartedBySomeoneElse(again, 11700, 'other'), false, 'Next works during the countdown of a repeat');
  assert.equal(step(again, T.songEnded(again, q4, 'a', again.rev, 23200, 'me')).itemId, 'b', 'then the queue goes on');

  const ever = step(start, T.setLoop(start, 'a', 'forever'));
  assert.ok(T.loopsForever(ever) && !T.loopsForever(once) && !T.loopsForever(null));
  let p = ever;
  for (let i = 1; i <= 5; i++) {
    p = step(p, T.songEnded(p, q4, 'a', p.rev, p.at + 10100, 'me'));
    assert.deepEqual([p.itemId, p.round, p.loops], ['a', i, { a: 'forever' }]);
  }
  // everyone was away: the song kept repeating every 10 s since it ended at 11500
  const away = step(ever, T.songEnded(ever, q4, 'a', ever.rev, 11500 + 34000, 'me'));
  assert.deepEqual([T.expectedPosition(away, 11500 + 34000), away.round], [4000, 4]);
  // pausing and seeking keep the round and the loops, leaving the song ends its loop but no other
  const both = step(p, T.setLoop(p, 'b', 'once'));
  assert.deepEqual(step(both, T.pause(both, 99999)).loops, { a: 'forever', b: 'once' });
  assert.equal(step(both, T.seek(both, 5, 99999)).round, 5);
  const next = step(both, T.advance(both, q4, 'a', 99999));
  assert.deepEqual([next.itemId, next.loops, next.round], ['b', { b: 'once' }, undefined], 'Next leaves a looping song');
  // the last song: the queue ends only when it doesn't loop
  const last = step(null, { ...T.startItem('x', 0), loops: { x: 'forever' } });
  assert.equal(T.songEnded(last, q4, 'x', last.rev, 50000).itemId, 'x');
  const end = step(last, T.advance(last, q4, 'x', 50000));
  assert.deepEqual([end.ended, end.loops], [true, undefined]);
  // a looping song that turned out unplayable, or was removed, is left
  assert.equal(T.songEnded(ever, [{ id: 'a', unplayable: 'x' }, { id: 'b' }], 'a', ever.rev, 11600).itemId, 'b');
  console.log('timeline loop: passed');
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
  // a repeat begins exactly then, too, and phones that notice it at different times agree
  const lp = { ...pb4, loops: { a: 'once' } };
  for (const now of [11200, 11900, 12400]) {
    const r = T.songEnded(lp, q4, 'a', lp.rev, now, 'me', 10400);
    assert.deepEqual([r.itemId, r.at, r.round, r.loops], ['a', 11900, 1, {}]);
  }
  assert.equal(T.songEnded(pb4, q4, 'a', pb4.rev, 11200, 'me', 10400).at, 11900, 'no loop: the next song');
  const slept = T.songEnded({ ...pb4, loops: { a: 'forever' } }, q4, 'a', pb4.rev, 11900 + 25000, 'me', 10400);
  assert.deepEqual([slept.at, slept.round], [11900 + 20800, 3], 'woke up two rounds later');
}
