// Pure helpers for the shared playback timeline. No I/O, so they are unit-tested.
//
// playback = { itemId, playing, positionMs, at, rev, ended, loops, round }
//   positionMs: position at server time `at`.
//   at may lie in the future: playback then starts at that moment, which gives
//   every phone time to buffer, and shows a countdown before it.
//   loops: { itemId: 'once' | 'forever' }, the songs that repeat. Kept here and not on the song,
//   so that using up a 'once' and restarting the song are one change that can't happen twice.
//   round: how many times the current song has repeated already.

export const START_LEAD_MS = 1500;   // delay before a newly started song begins
export const PREV_RESTART_MS = 3000; // "previous" restarts the song after this point

export function expectedPosition(playback, serverNow) {
  if (!playback || !playback.itemId) return 0;
  if (!playback.playing) return playback.positionMs || 0;
  return (playback.positionMs || 0) + (serverNow - (playback.at || serverNow));
}

// Queue as array sorted by order (ties broken by id for determinism).
export function sortedQueue(queueObj) {
  return Object.entries(queueObj || {})
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => (a.order - b.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function nextItem(queue, currentId) {
  if (!queue.length) return null;
  const i = queue.findIndex((q) => q.id === currentId);
  if (i < 0) return queue.find((q) => !q.unplayable) || null;
  for (let j = i + 1; j < queue.length; j++) if (!queue[j].unplayable) return queue[j];
  return null;
}

export function prevItem(queue, currentId) {
  const i = queue.findIndex((q) => q.id === currentId);
  for (let j = i - 1; j >= 0; j--) if (!queue[j].unplayable) return queue[j];
  return null;
}

// Order value that places an item directly after the current one.
export function orderAfterCurrent(queue, currentId) {
  const i = queue.findIndex((q) => q.id === currentId);
  if (i < 0) return queue.length ? queue[queue.length - 1].order + 1 : 1;
  const cur = queue[i].order;
  const following = queue[i + 1];
  return following ? (cur + following.order) / 2 : cur + 1;
}

// Order value that puts a song at position `index` of the queue. `others` is the sorted
// queue without that song. Returns null when the neighbours are too close together to
// fit a value between them (after very many moves); the caller then renumbers.
export function orderAt(others, index) {
  const i = Math.max(0, Math.min(index, others.length));
  const before = others[i - 1];
  const after = others[i];
  if (!before && !after) return 1;
  if (!before) return after.order - 1;
  if (!after) return before.order + 1;
  const mid = (before.order + after.order) / 2;
  return mid > before.order && mid < after.order && after.order - before.order > 1e-9 ? mid : null;
}

export function orderAtEnd(queue) {
  return queue.length ? queue[queue.length - 1].order + 1 : 1;
}

// --- state transitions: each returns the new playback object (or null for "no change").

export function startItem(itemId, serverNow, prevRev = 0, by = null) {
  return { itemId, playing: true, positionMs: 0, at: serverNow + START_LEAD_MS, rev: prevRev + 1, ended: false, by };
}

export function justStartedBySomeoneElse(pb, serverNow, me) {
  return !!pb.playing && !pb.positionMs && serverNow < pb.at && !!pb.by && pb.by !== me;
}

export function play(pb, serverNow, by) {
  if (!pb || !pb.itemId || pb.playing) return null;
  return { ...pb, playing: true, at: serverNow + 300, ended: false, rev: (pb.rev || 0) + 1, by };
}

export function pause(pb, serverNow, by) {
  if (!pb || !pb.itemId || !pb.playing) return null;
  return { ...pb, playing: false, positionMs: Math.max(0, expectedPosition(pb, serverNow)), at: serverNow, rev: (pb.rev || 0) + 1, by };
}

export function seek(pb, positionMs, serverNow, by) {
  if (!pb || !pb.itemId) return null;
  const pos = Math.max(0, Math.round(positionMs));
  return pb.playing
    ? { ...pb, positionMs: pos, at: serverNow + 300, rev: (pb.rev || 0) + 1, by }
    : { ...pb, positionMs: pos, at: serverNow, rev: (pb.rev || 0) + 1, by };
}

// Advance past `fromItemId`. Guarded: does nothing if another phone already advanced.
export const LATE_MS = 2000;

// lengthMs: given when the song plays to its end, its real length. The next song then begins
// exactly at that end. Every phone works out the same moment by itself, so none has to hear
// from another one first, and there is no silence in which a locked phone falls asleep.
export function advance(pb, queue, fromItemId, serverNow, by, lengthMs = 0) {
  if (!pb || pb.itemId !== fromItemId) return null;
  const nxt = nextItem(queue, fromItemId);
  const cur = queue.find((q) => q.id === fromItemId);
  if (nxt && pb.playing && lengthMs > 0) {
    return { itemId: nxt.id, playing: true, positionMs: 0, at: pb.at + (lengthMs - (pb.positionMs || 0)), rev: (pb.rev || 0) + 1, ended: false, by };
  }
  if (nxt && pb.playing && cur?.durationMs) {
    // Nobody had the Jam open when the song ended (e.g. all screens locked while the
    // Spotify apps played on): the next song began when this one ended, not now.
    const endAt = pb.at + (cur.durationMs - (pb.positionMs || 0));
    if (serverNow - endAt > LATE_MS) {
      return { itemId: nxt.id, playing: true, positionMs: 0, at: endAt, rev: (pb.rev || 0) + 1, ended: false, by };
    }
  }
  if (nxt) return startItem(nxt.id, serverNow, pb.rev || 0, by);
  return { ...pb, playing: false, positionMs: 0, at: serverNow, ended: true, rev: (pb.rev || 0) + 1, by };
}

// --- looping a song

export const loopOf = (pb, itemId) => pb?.loops?.[itemId] || null;
export const loopsForever = (pb) => !!pb?.itemId && !pb.ended && loopOf(pb, pb.itemId) === 'forever';

// What the loop button does next: off → once → forever → off.
export const nextLoop = (loop) => (!loop ? 'once' : loop === 'once' ? 'forever' : null);

export function setLoop(pb, itemId, loop) {
  if (!pb || loopOf(pb, itemId) === loop) return null;
  const loops = { ...pb.loops };
  if (loop) loops[itemId] = loop; else delete loops[itemId];
  return { ...pb, loops };
}

// Every change of the playback goes through this: the loop settings are kept, except that a
// song which is left (skipped, or its queue ended) starts without a loop the next time.
export function carryLoops(pb, out) {
  if (!out) return out;
  const { loops: kept = pb?.loops, ...rest } = out;
  const loops = { ...kept };
  if (pb?.itemId && (out.itemId !== pb.itemId || out.ended)) delete loops[pb.itemId];
  return Object.keys(loops).length ? { ...rest, loops } : rest;
}

// The song plays to its end: repeat it if it loops, otherwise go on. A repeat keeps the same
// itemId, so `rev` tells whether another phone has reported this same end already.
// lengthMs: see advance(). A repeat, too, begins exactly at the end of the round before it.
export function songEnded(pb, queue, itemId, rev, serverNow, by, lengthMs = 0) {
  if (!pb || pb.itemId !== itemId || pb.rev !== rev) return null;
  const loop = loopOf(pb, itemId);
  const cur = queue.find((q) => q.id === itemId);
  if (!loop || !cur || cur.unplayable) return advance(pb, queue, itemId, serverNow, by, lengthMs);
  let at = serverNow + START_LEAD_MS;
  let rounds = 1;
  const length = lengthMs || cur.durationMs;
  if (pb.playing && length) {
    const end = pb.at + length - (pb.positionMs || 0);
    // Without lengthMs, as in advance(): only if nobody had the Jam open when the song ended.
    if (lengthMs || serverNow - end > LATE_MS) {
      const missed = loop === 'forever' ? Math.max(0, Math.floor((serverNow - end) / length)) : 0;
      rounds += missed;
      at = end + missed * length;
    }
  }
  // No `by`: Next pressed during the countdown is meant for this song, not for the one before.
  const again = { ...startItem(itemId, serverNow, pb.rev, null), at, round: (pb.round || 0) + rounds, loops: pb.loops };
  return loop === 'once' ? setLoop(again, itemId, null) : again;
}

// The song turned out to be unplayable. Often it had just been started, so there is silence:
// the next one follows quickly.
export const SKIP_LEAD_MS = 300;
export function skipUnplayable(pb, queue, fromItemId, serverNow, by) {
  const out = advance(pb, queue, fromItemId, serverNow, by);
  return out?.playing && out.at > serverNow ? { ...out, at: serverNow + SKIP_LEAD_MS } : out;
}

export function previous(pb, queue, serverNow, by) {
  if (!pb || !pb.itemId) return null;
  if (expectedPosition(pb, serverNow) > PREV_RESTART_MS) return seek(pb, 0, serverNow, by);
  const p = prevItem(queue, pb.itemId);
  if (!p) return seek(pb, 0, serverNow, by);
  return startItem(p.id, serverNow, pb.rev || 0, by);
}
