// Song-start sync on simulated phones, in virtual time: the app's real Engine and
// YouTubeSource drive the YouTube stand-in from mocks.mjs through many songs in seconds.
// What is measured is where the sound really is, not the phone's coarse position clock.
import assert from 'node:assert/strict';
import { YT_MOCK } from './mocks.mjs';

// ---------------------------------------------------------------- virtual clock & random numbers
let now = 1_800_000_000_000;
const START = now;
let timers = [];
let nextId = 1;
const real = { setImmediate };
const add = (fn, ms, every) => { const id = nextId++; timers.push({ id, at: now + Math.max(0, ms || 0), fn, every }); return id; };
// The YouTube player runs in its own frame. Its timers are marked, because a locked phone
// treats Jam's own page differently (see `lock`).
const playerTimer = (fn, ms, every) => { const id = add(fn, ms, every); timers.at(-1).player = true; return id; };
// A locked iPhone: Jam's page runs only while it plays sound. In silence its timers and its
// connection stand still; only what the player reports still gets through. With `coarse`, its
// timers come late as well, on full seconds only.
let lock = null;
const silent = () => window.__yt?.getPlayerState() !== 1;
const asleep = (t) => lock && !t.player && silent();
const drop = (id) => { timers = timers.filter((t) => t.id !== id); };
Date.now = () => Math.floor(now);
globalThis.performance = { now: () => now - START };
globalThis.setTimeout = (fn, ms) => add(fn, ms);
globalThis.setInterval = (fn, ms) => add(fn, ms, Math.max(1, ms));
globalThis.clearTimeout = drop;
globalThis.clearInterval = drop;
const settle = () => new Promise((r) => real.setImmediate(r));
async function run(ms) {
  const until = now + ms;
  for (;;) {
    const t = timers.filter((x) => !asleep(x)).reduce((a, b) => (!a || b.at < a.at || (b.at === a.at && b.id < a.id) ? b : a), null);
    if (!t || t.at > until) break;
    if (lock?.coarse && !t.player && t.at % 1000) { t.at += 1000 - (t.at % 1000); continue; }
    now = Math.max(now, t.at);
    if (t.every) t.at = now + t.every; else drop(t.id);
    t.fn();
    await settle();
  }
  now = until;
}
function seeded(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- just enough browser
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: 'http://x', search: '', pathname: '/' };
const element = () => ({ style: {}, attrs: {}, addEventListener() {}, replaceWith() {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? this[k]; } });
globalThis.document = { hidden: false, createElement: element, getElementById: () => element(), head: { appendChild() {} } };
globalThis.window = globalThis;
window.addEventListener = () => {};

const { Engine } = await import('../docs/js/engine.js');
const { YouTubeSource } = await import('../docs/js/sources/youtube.js');
const T = await import('../docs/js/timeline.js');

// ---------------------------------------------------------------- one phone in a Jam
async function simPhone({ seed, latency, quantize = 0, songs, hidden = false, joinAt = 0, fresh = true, loadMs = 0 }) {
  timers = [];
  lock = null;
  if (fresh) store.clear();
  Math.random = seeded(seed);
  document.hidden = hidden;
  Object.assign(window, { YT: undefined, __yt: undefined, __ytLatency: latency, __ytQuantize: quantize });
  new Function('setTimeout', 'setInterval', 'clearTimeout', YT_MOCK)((f, ms) => playerTimer(f, ms), (f, ms) => playerTimer(f, ms, ms), drop);
  if (loadMs) { // a slow connection: the player takes this long to be ready
    const P = window.YT.Player;
    window.YT.Player = class extends P {
      constructor(el, o) { super(el, { ...o, events: { ...o.events, onReady: (e) => setTimeout(() => o.events.onReady(e), loadMs) } }); }
    };
  }
  await run(Math.random() * 500); // the app's own ticks are not in step with the song
  const queue = songs.map((ref, i) => ({ id: `s${i}`, source: 'youtube', ref, order: i + 1 }));
  const room = {
    queue,
    data: { playback: { ...T.startItem('s0', now, 0), at: now + T.START_LEAD_MS - joinAt } },
    itemById: (id) => queue.find((q) => q.id === id) || null,
    fillMeta: (id, m) => { const q = room.itemById(id); for (const k of Object.keys(m)) q[k] ??= m[k]; },
    set: (pb) => { if (pb) { room.data.playback = pb; engine.tick(); } },
    change: async (out) => { room.set(T.carryLoops(room.data.playback, out)); return true; },
    advanceFrom: (id, lengthMs, step = T.advance) => room.change(step(room.data.playback, queue, id, now, 'me', lengthMs)),
    songEnded: (id, rev, lengthMs) => room.change(T.songEnded(room.data.playback, queue, id, rev, now, 'me', lengthMs)),
  };
  let engine;
  const mount = { hidden: true, replaceChildren() {} };
  const yt = new YouTubeSource({ mount, onEnded: (id) => engine.ended(id), onMeta: (id, m) => room.fillMeta(id, m), onUnplayable() {}, onStatus() {}, onReady: () => engine.tick() });
  engine = new Engine(room, { youtube: yt }, { onStatus() {} });
  const p = {
    room, engine, yt,
    expected: () => T.expectedPosition(room.data.playback, now),
    off: () => Math.round(window.__yt._now() * 1000 - p.expected()),
    seeks: () => window.__yt.seeks || 0,
    lead: () => Math.round(yt.lead),
  };
  engine.tick();
  await settle();
  return p;
}
const pct = (a, q) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))];
const report = (label, a) => { const m = a.map(Math.abs); console.log(`   ${label}: median ${pct(m, 0.5)} ms, 95% within ${pct(m, 0.95)} ms, worst ${Math.max(...m)} ms (${a.length} runs)`); return m; };

// ======================================================================= tests

// All parts by default. They take a while, so each can also run alone, side by side:
// node test/sync.test.mjs starts | locked | loops
const part = (name) => !process.argv[2] || process.argv[2] === name;

const SONGS = ['LONGLONGLON', 'LONGLONGL0N', 'LONGLONGL1N'];
const RUNS = 300;
// [phone, how it behaves, allowed offset in the first song, and in later songs]
const PHONES = [
  ['fast phone', { latency: 120 }, 60, 60],
  ['medium phone, coarse clock', { latency: 500, quantize: 0.25 }, 300, 250],
  ['slow Android phone, coarse clock', { latency: 900, quantize: 0.25 }, 300, 250],
  ['slow phone joining mid-song, player loads slowly', { latency: 900, quantize: 0.25, loadMs: 900, joinAt: 8000 }, 300, 250],
];
for (const [name, opts, firstMax, laterMax] of part('starts') ? PHONES : []) {
  const off = [[], [], []];
  let seeks = 0;
  for (let seed = 1; seed <= RUNS; seed++) {
    const p = await simPhone({ seed, songs: SONGS, ...opts });
    for (let k = 0; k < SONGS.length; k++) {
      await run(6500);
      off[k].push(p.off());
      const before = p.seeks();
      await run(4000);
      seeks += p.seeks() - before;
      await p.room.advanceFrom(`s${k}`);
    }
    assert.ok(!window.__yt.calls.some((c) => c.startsWith('rate:')), 'speed never changed');
    p.engine.destroy();
  }
  console.log(`  ${name}`);
  const [first, ...later] = off.map((a, k) => report(`song ${k + 1}`, a));
  assert.ok(Math.max(...first) <= firstMax, `${name}: first song off by up to ${Math.max(...first)} ms`);
  assert.ok(Math.max(...later.flat()) <= laterMax, `${name}: later song off by up to ${Math.max(...later.flat())} ms`);
  assert.equal(seeks, 0, `${name}: no seeking once a song has settled`);
}

{
  // the player loads slowly: the time that took must not be learned as this phone's start delay
  const p = await simPhone({ seed: 5, latency: 120, loadMs: 1000, joinAt: 8000, songs: SONGS });
  await run(6000);
  assert.ok(p.lead() < 250, `learned ${p.lead()} ms for a phone that needs about 120 ms`);
  p.engine.destroy();
}
{
  // 5 s apart in the middle of a song is left alone, 31 s is pulled back
  const p = await simPhone({ seed: 6, latency: 300, songs: SONGS, joinAt: 40000 });
  await run(8000);
  const y = window.__yt;
  const shift = (s) => { y.base = y._now() - s; y.since = performance.now(); };
  const before = p.seeks();
  shift(5);
  await run(10000);
  assert.equal(p.seeks(), before, '5 s apart: untouched');
  shift(26.5);
  await run(6000);
  assert.ok(Math.abs(p.off()) < 300 && p.seeks() === before + 1, `31 s apart: one seek, now ${p.off()} ms`);
  p.engine.destroy();
}
{
  // this phone's video ended early, then someone goes back in the song: it plays again
  const p = await simPhone({ seed: 7, latency: 120, songs: ['dQw4w9WgXcQ'] }); // 30 s
  await run(10000);
  const y = window.__yt;
  y.base = 29.5; y.since = performance.now(); // ran ahead by about 20 s
  await run(1500);
  assert.equal(y.getPlayerState(), 0, 'ended here');
  assert.equal(p.room.data.playback.itemId, 's0', 'the Jam does not skip because of one phone');
  p.room.set(T.seek(p.room.data.playback, 5000, now));
  await run(3000);
  assert.equal(y.getPlayerState(), 1, 'plays again after going back');
  assert.ok(Math.abs(p.off()) < 300, `at the right spot (${p.off()} ms)`);
  p.engine.destroy();
}
{
  // a tap while the video is buffering must not make it buffer again
  const p = await simPhone({ seed: 8, latency: 900, songs: SONGS, joinAt: 20000 });
  await run(300);
  const before = p.seeks();
  for (let i = 0; i < 5; i++) { p.engine.kick(); await run(50); }
  assert.equal(p.seeks(), before, 'taps while buffering do nothing');
  p.engine.destroy();
}
{
  // the previous song's title and length are not written to the next song
  const p = await simPhone({ seed: 9, latency: 120, songs: ['aaaaaaaaaaa', 'LONGLONGLON'] });
  await run(4000);
  await p.room.advanceFrom('s0');
  window.__yt.ev.onStateChange({ data: 1 }); // the old video reports "playing" once more
  await run(4000);
  assert.equal(p.room.queue[1].durationMs, 120000, 'length of its own video');
  p.engine.destroy();
}
{
  // a player problem on one phone is retried there, and does not skip the song for everyone
  const p = await simPhone({ seed: 10, latency: 120, songs: SONGS });
  let skipped = 0; const status = [];
  p.yt.cb.onUnplayable = () => { skipped++; };
  p.yt.cb.onStatus = (s) => status.push(s?.kind || null);
  await run(4000);
  window.__yt.ev.onError({ data: 5 });
  await run(3000);
  assert.equal(window.__yt.calls.filter((c) => c === 'load').length, 1, 'loaded once more');
  assert.equal(window.__yt.getPlayerState(), 1);
  window.__yt.ev.onError({ data: 5 });
  await run(3000);
  assert.deepEqual([skipped, status.at(-1)], [0, 'yt-error'], 'explained, not skipped');
  await p.room.advanceFrom('s0');
  await run(3000);
  assert.deepEqual([status.at(-1), window.__yt.getPlayerState()], [null, 1], 'the next song plays');
  window.__yt.ev.onError({ data: 150 });
  assert.equal(skipped, 1, 'a video that may not be embedded is skipped for everyone');
  p.engine.destroy();
}
{
  // two videos in a row that may not be embedded: both are skipped, and the one after them plays
  const p = await simPhone({ seed: 12, latency: 120, songs: ['LONGLONGLON', 'NOEMBED0001', 'NOEMBED0002', 'LONGLONGL0N'] });
  const skipped = [];
  p.yt.cb.onUnplayable = (id) => { skipped.push(id); p.room.itemById(id).unplayable = 'x'; p.room.advanceFrom(id, 0, T.skipUnplayable); };
  await run(4000);
  await p.room.advanceFrom('s0');
  await run(12000);
  assert.deepEqual(skipped, ['s1', 's2']);
  assert.deepEqual([p.room.data.playback.itemId, window.__yt.getPlayerState()], ['s3', 1], 'the next good song plays');
  assert.ok(Math.abs(p.off()) < 200);
  p.engine.destroy();
}
{
  // a late error of the previous video doesn't skip the new song
  const p = await simPhone({ seed: 13, latency: 120, songs: SONGS });
  let skipped = 0;
  p.yt.cb.onUnplayable = () => { skipped++; };
  await run(4000);
  await p.room.advanceFrom('s0');
  window.__yt.ev.onError({ data: 150 });
  await run(4000);
  assert.deepEqual([skipped, window.__yt.getPlayerState()], [0, 1]);
  p.engine.destroy();
}
{
  // the playing song disappeared from the queue: the Jam moves on instead of waiting forever
  const p = await simPhone({ seed: 11, latency: 120, songs: SONGS });
  await run(3000);
  p.room.queue.splice(0, 1);
  await run(4000);
  assert.equal(p.room.data.playback.itemId, 's1');
  p.engine.destroy();
}
// A looping song: every repeat starts like a new song, in sync, also on a locked phone.
for (const [name, opts, max] of !part('loops') ? [] : [
  ['fast phone', { latency: 120 }, 60],
  ['slow Android phone, coarse clock', { latency: 900, quantize: 0.25 }, 250],
  ['screen locked', { latency: 120, hidden: true }, 60],
]) {
  const off = [];
  for (let seed = 1; seed <= 40; seed++) {
    const p = await simPhone({ seed, songs: ['bbbbbbbbbbb', 'LONGLONGLON'], ...opts }); // 20 s
    p.room.change(T.setLoop(p.room.data.playback, 's0', 'forever'));
    await run(6000);
    for (let round = 1; round <= 3; round++) {
      while ((p.room.data.playback.round || 0) < round) await run(200);
      await run(8000);
      assert.deepEqual([p.room.data.playback.itemId, p.room.data.playback.round, window.__yt.getPlayerState()], ['s0', round, 1], `${name}: repeats`);
      off.push(p.off());
    }
    p.room.change(T.setLoop(p.room.data.playback, 's0', null));
    await run(20000);
    assert.equal(p.room.data.playback.itemId, 's1', 'loop off: goes on after this round');
    assert.ok(!window.__yt.calls.some((c) => c.startsWith('rate:')), 'speed never changed');
    p.engine.destroy();
  }
  const m = report(`repeats, ${name}`, off);
  assert.ok(Math.max(...m) <= max, `${name}: a repeat was off by ${Math.max(...m)} ms`);
}

// ---------------------------------------------------------------- locked iPhone, song after song
// `other`: when another phone's change of song reaches this one, relative to the end of the song.
// null = never (this phone hears nothing from the others).
async function lockedRun({ seed, latency, coarse, other, off = 0, fresh = true }) {
  const p = await simPhone({ seed, latency, quantize: 0.25, songs: ['aaaaaaaaaaa', 'dQw4w9WgXcQ', 'bbbbbbbbbbb', 'LONGLONGLON'], fresh });
  for (const q of p.room.queue) q.durationMs = { aaaaaaaaaaa: 13000, dQw4w9WgXcQ: 30000, bbbbbbbbbbb: 20000, LONGLONGLON: 120000 }[q.ref]; // rounded up, as YouTube states it
  await run(6000);
  lock = { coarse };
  const y = window.__yt;
  if (off) { y.base = y._now() + off / 1000; y.since = performance.now(); }
  const out = { off: [], silence: 0, jumps: 0 };
  let quiet = 0;
  for (let k = 1; k < 4; k++) {
    const pb = p.room.data.playback;
    const end = pb.at + y._dur() * 1000;
    let told = other === null;
    let seen = 0; let seeks = 0;
    for (let guard = 0; guard < 8000 && seen < 5000; guard++) {
      await run(10);
      quiet = silent() ? quiet + 10 : 0;
      out.silence = Math.max(out.silence, quiet);
      if (!told && now >= end + other && !silent()) {
        told = true;
        const cur = p.room.data.playback;
        if (cur.itemId === `s${k - 1}`) p.room.set({ ...T.advance(cur, p.room.queue, cur.itemId, now, 'other', y._dur() * 1000) });
      }
      if (y.videoId === p.room.queue[k].ref && !silent()) { if (!seen) seeks = p.seeks(); seen += 10; }
    }
    if (seen < 5000) return { ...out, died: k };
    out.jumps += p.seeks() - seeks;
    out.off.push(p.off());
  }
  p.engine.destroy();
  return out;
}
if (part('locked')) console.log('  locked iPhone, 3 song changes');
for (const [name, o] of !part('locked') ? [] : [
  ['hears nothing from the others', { other: null }],
  ['another phone changes first', { other: -900 }],
  ['another phone changes later', { other: 400 }],
  ['this phone is 0.3 s ahead', { other: null, off: 300 }],
  ['this phone is 0.3 s behind', { other: 0, off: -300 }],
  ['timers a second late', { other: null, coarse: true }],
]) {
  for (const latency of [120, 500, 900]) {
    const runs = [];
    for (let seed = 1; seed <= 60; seed++) runs.push(await lockedRun({ seed, latency, ...o }));
    const died = runs.filter((r) => r.died).length;
    const offs = runs.flatMap((r) => r.off.map(Math.abs));
    const changes = runs.length * 3;
    console.log(`   ${name}, phone needs ${latency} ms: went silent ${died}/${runs.length}, silence up to ${Math.max(...runs.map((r) => r.silence))} ms, `
      + `off by ${offs.length ? pct(offs, 0.5) : '-'} ms, at most ${offs.length ? Math.max(...offs) : '-'} ms, corrections ${runs.reduce((a, r) => a + r.jumps, 0)}/${changes}`);
    if (process.env.PROBE) continue;
    assert.equal(died, 0, `${name}: the music stops on a locked iPhone`);
    assert.ok(Math.max(...runs.map((r) => r.silence)) <= latency * 1.2 + 60, `${name}: silence only while the player starts`);
    // the last case is only for a phone whose browser has no background timers (ticker.js)
    assert.ok(Math.max(...offs) <= (o.coarse ? 500 : 300), `${name}: together with the others`);
    if (!o.coarse && !o.off && latency < 900) assert.equal(runs.reduce((a, r) => a + r.jumps, 0), 0, `${name}: starts right, without a correction`);
  }
}
{
  // locked, and the next video may not be embedded: the one after it follows without a long silence
  for (let seed = 1; seed <= 40; seed++) {
    const p = await simPhone({ seed, latency: 500, songs: ['aaaaaaaaaaa', 'NOEMBED0001', 'LONGLONGLON'] });
    p.yt.cb.onUnplayable = (id) => { p.room.itemById(id).unplayable = 'x'; p.room.advanceFrom(id, 0, T.skipUnplayable); };
    await run(6000);
    lock = {};
    await run(12000);
    assert.deepEqual([p.room.data.playback.itemId, window.__yt.getPlayerState()], ['s2', 1], 'goes on after a refused video');
    assert.ok(Math.abs(p.off()) < 350, `in sync after a refused video (${p.off()} ms)`);
    p.engine.destroy();
  }
}
{
  // unlocked after a while without a connection: the others count their changes differently,
  // but are at the same spot. The music must go on untouched.
  const p = await simPhone({ seed: 21, latency: 500, songs: ['aaaaaaaaaaa', 'LONGLONGLON'] });
  await run(6000);
  lock = {};
  await run(14000);
  const before = [p.seeks(), window.__yt.calls.length];
  lock = null;
  const cur = p.room.data.playback;
  assert.equal(cur.itemId, 's1');
  p.room.set({ ...cur, rev: cur.rev + 3, at: cur.at + 40, by: 'other' });
  await run(5000);
  assert.deepEqual([p.seeks(), window.__yt.calls.length], before, 'no jump or restart after unlocking');
  p.room.set(T.seek(p.room.data.playback, 60000, now));
  await run(3000);
  assert.ok(Math.abs(p.off()) < 300 && p.seeks() === before[0] + 1, 'a real seek still counts');
  p.engine.destroy();
}
{
  // the last song is played to its very end, not cut short
  const p = await simPhone({ seed: 22, latency: 900, songs: ['aaaaaaaaaaa'] });
  await run(20000);
  assert.ok(p.room.data.playback.ended);
  assert.ok(window.__yt.base >= 12, 'to the end');
  p.engine.destroy();
}
// ---------------------------------------------------------------- locked iPhone, a song that loops
// The last or only song of the queue, or followed by others: a repeat may not leave silence either.
async function lockedLoop({ seed, latency, other, loop, rest }) {
  const p = await simPhone({ seed, latency, quantize: 0.25, songs: ['aaaaaaaaaaa', ...rest] }); // 12 s
  for (const q of p.room.queue) q.durationMs = { aaaaaaaaaaa: 13000, LONGLONGLON: 120000 }[q.ref];
  p.room.change(T.setLoop(p.room.data.playback, 's0', loop));
  await run(6000);
  lock = {};
  const y = window.__yt;
  const out = { off: [], silence: 0, jumps: 0, went: [] };
  const rounds = loop === 'once' ? 1 + rest.length : 3;
  let quiet = 0;
  for (let k = 1; k <= rounds; k++) {
    const pb = p.room.data.playback;
    const end = pb.at + y._dur() * 1000;
    let told = other === null;
    const loads = y.calls.filter((c) => c === 'load').length;
    const seeks = p.seeks();
    while (now < end + 5000) {
      await run(10);
      quiet = silent() ? quiet + 10 : 0;
      out.silence = Math.max(out.silence, quiet);
      if (!told && now >= end + other && !silent()) {
        told = true;
        const cur = p.room.data.playback;
        if (cur.rev === pb.rev) p.room.change(T.songEnded(cur, p.room.queue, 's0', cur.rev, now, 'other', y._dur() * 1000));
      }
    }
    if (silent()) return { ...out, died: k };
    assert.equal(y.calls.filter((c) => c === 'load').length, loads + 1, 'started once per round');
    out.jumps += p.seeks() - seeks;
    out.off.push(p.off());
    out.went.push(`${p.room.data.playback.itemId}:${p.room.data.playback.round || 0}`);
  }
  p.engine.destroy();
  return out;
}
if (part('loops')) console.log('  locked iPhone, looping song');
for (const [name, o, went] of !part('loops') ? [] : [
  ['only song, forever', { loop: 'forever', rest: [], other: null }, ['s0:1', 's0:2', 's0:3']],
  ['forever, others behind it', { loop: 'forever', rest: ['LONGLONGLON'], other: null }, ['s0:1', 's0:2', 's0:3']],
  ['once, then the next song', { loop: 'once', rest: ['LONGLONGLON'], other: null }, ['s0:1', 's1:0']],
  ['another phone repeats first', { loop: 'forever', rest: [], other: -900 }, ['s0:1', 's0:2', 's0:3']],
  ['another phone repeats later', { loop: 'forever', rest: [], other: 400 }, ['s0:1', 's0:2', 's0:3']],
]) {
  for (const latency of [120, 500, 900]) {
    const runs = [];
    for (let seed = 1; seed <= 40; seed++) runs.push(await lockedLoop({ seed, latency, ...o }));
    const silence = Math.max(...runs.map((r) => r.silence));
    const offs = runs.flatMap((r) => r.off.map(Math.abs));
    console.log(`   ${name}, phone needs ${latency} ms: went silent ${runs.filter((r) => r.died).length}/${runs.length}, silence up to ${silence} ms, off by at most ${Math.max(...offs)} ms, corrections ${runs.reduce((a, r) => a + r.jumps, 0)}`);
    if (process.env.PROBE) continue;
    for (const r of runs) assert.deepEqual([r.died, r.went], [undefined, went], name);
    assert.ok(silence <= latency * 1.2 + 60, `${name}: silence only while the player starts`);
    assert.ok(Math.max(...offs) <= 300, `${name}: together with the others`);
    if (latency < 900) assert.equal(runs.reduce((a, r) => a + r.jumps, 0), 0, `${name}: no correction`);
  }
}
if (part('loops')) {
  // locked during the last song: a recommended one joins the queue late, and still follows without a gap
  for (const before of [60000, 8000, 3000, 1500]) {
    for (let seed = 1; seed <= 20; seed++) {
      const p = await simPhone({ seed, latency: 500, songs: ['LONGLONGLON'] });
      p.room.queue[0].durationMs = 120000;
      await run(6000);
      lock = {};
      const end = p.room.data.playback.at + 120000;
      await run(end - before - now);
      p.room.queue.push({ id: 'rec1', source: 'youtube', ref: 'bbbbbbbbbbb', order: 2, rec: true, durationMs: 20000 });
      p.engine.tick();
      let quiet = 0; let longest = 0;
      while (now < end + 6000) { await run(10); quiet = silent() ? quiet + 10 : 0; longest = Math.max(longest, quiet); }
      assert.deepEqual([p.room.data.playback.itemId, silent()], ['rec1', false], `added ${before} ms before the end`);
      assert.ok(longest <= 660 && Math.abs(p.off()) <= 300, `silence ${longest} ms, off ${p.off()} ms`);
      p.engine.destroy();
    }
  }
  console.log('   recommended song added up to 1.5 s before the end: follows without a gap');
}
console.log('sync: all passed');
