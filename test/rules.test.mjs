// Checks database.rules.json against the local Firebase emulator (database 9000, auth 9099):
// unknown fields are refused, and only Jams unused for more than
// 40 days can be listed or deleted.
import assert from 'node:assert/strict';
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInAnonymously } from 'firebase/auth';
import { safeThumb } from '../docs/js/thumbs.js';
import {
  getDatabase, connectDatabaseEmulator, ref, get, set, update, remove, push, serverTimestamp,
  query, orderByValue, endAt, limitToFirst, goOffline,
} from 'firebase/database';

const NS = 'demo-jam-default-rtdb';
const DAY = 24 * 60 * 60 * 1000;
const STALE = 40 * DAY;

const app = initializeApp({ apiKey: 'demo-key', projectId: 'demo-jam', databaseURL: `http://127.0.0.1:9000?ns=${NS}` });
const auth = getAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const db = getDatabase(app);
connectDatabaseEmulator(db, '127.0.0.1', 9000);
const { user } = await signInAnonymously(auth);
const uid = user.uid;

// Admin writes bypass the rules (the emulator accepts "Bearer owner").
async function admin(path, value) {
  const r = await fetch(`http://127.0.0.1:9000/${path}.json?ns=${NS}`, {
    method: value === null ? 'DELETE' : 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: value === null ? undefined : JSON.stringify(value),
  });
  assert.ok(r.ok, `admin write ${path}: ${r.status}`);
}
async function adminGet(path) {
  const r = await fetch(`http://127.0.0.1:9000/${path}.json?ns=${NS}`, { headers: { Authorization: 'Bearer owner' } });
  return r.json();
}

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function code() {
  return Array.from({ length: 6 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join('');
}

async function allowed(p) { await p; }
async function refused(p, what) {
  await assert.rejects(p, /permission[_ ]denied/i, `should be refused: ${what}`);
}

function createRoom(c) {
  return update(ref(db), { [`rooms/${c}/meta`]: { createdAt: Date.now(), createdBy: uid }, [`activity/${c}`]: serverTimestamp() });
}
const song = { source: 'youtube', ref: 'dQw4w9WgXcQ', order: 1, title: 'A song', addedBy: uid, addedByName: 'Ann', addedAt: 1 };

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e) { failures++; console.log(`✗ ${name}\n  ${e.stack}`); }
}

const room = code();

await test('A Jam is created together with its activity time, and a taken code is refused', async () => {
  await allowed(createRoom(room));
  const a = (await adminGet(`activity/${room}`));
  assert.ok(Math.abs(a - Date.now()) < 60000, 'activity is the server time');
  await refused(createRoom(room), 'creating a Jam whose code is taken');
  await refused(set(ref(db, `rooms/${code()}/meta`), { createdAt: 1, createdBy: uid }), 'a Jam without an activity entry');
  await refused(set(ref(db, `rooms/${code()}/queue/x`), song), 'a song in a Jam that does not exist');
});

await test('Normal use still works: join, add, move, play, mark unplayable, remove, leave', async () => {
  await allowed(set(ref(db, `rooms/${room}/members/${uid}`), { name: 'Ann', joinedAt: 1, spotify: false }));
  await allowed(update(ref(db, `rooms/${room}/members/${uid}`), { spotify: true }));
  const r = push(ref(db, `rooms/${room}/queue`));
  await allowed(set(r, { ...song, ytMatch: 'none', durationMs: 200000, thumb: 'https://i.ytimg.com/x.jpg' }));
  await allowed(update(ref(db, `rooms/${room}/queue`), { [`${r.key}/order`]: 2 }));
  await allowed(update(ref(db, `rooms/${room}/queue/${r.key}`), { unplayable: 'blocked' }));
  await allowed(set(ref(db, `rooms/${room}/playback`), { itemId: r.key, playing: true, positionMs: 0, at: 1, rev: 1, ended: false, by: uid }));
  await allowed(set(ref(db, `activity/${room}`), serverTimestamp()));
  await allowed(remove(ref(db, `rooms/${room}/queue/${r.key}`)));
  await allowed(remove(ref(db, `rooms/${room}/members/${uid}`)));
});

await test('Unknown fields are refused at every level', async () => {
  await refused(set(ref(db, `rooms/${room}/junk`), 'x'), 'unknown room field');
  await refused(set(ref(db, `rooms/${room}/queue/a`), { ...song, junk: 'x' }), 'unknown song field');
  await refused(set(ref(db, `rooms/${room}/members/${uid}`), { name: 'Ann', junk: 'x' }), 'unknown member field');
  await refused(set(ref(db, `rooms/${room}/playback`), { itemId: 'a', playing: true, positionMs: 0, at: 1, rev: 1, junk: 1 }), 'unknown playback field');
  await refused(set(ref(db, `rooms/${room}/meta/junk`), 'x'), 'changing meta');
  await refused(set(ref(db, `junk/x`), 'x'), 'unknown top-level path');
  await refused(set(ref(db, `rooms/${room}/queue/a`), { ...song, title: 'x'.repeat(201) }), 'over-long title');
});

await test('Loops: only "once" and "forever" can be stored', async () => {
  const pb = { itemId: 'a', playing: true, positionMs: 0, at: 1, rev: 1 };
  const put = (x) => set(ref(db, `rooms/${room}/playback`), { ...pb, ...x });
  await allowed(put({ loops: { a: 'once', b: 'forever' }, round: 2 }));
  await allowed(put({}));
  await refused(put({ loops: { a: 'twice' } }), 'an unknown loop');
  await refused(put({ loops: { a: { x: 1 } } }), 'more than a loop');
  await refused(put({ loops: 'once' }), 'loops without a song');
  await refused(put({ round: 'x' }), 'a round that is no number');
});

await test('Other people, deleting playback, or wiping an active Jam are refused', async () => {
  await refused(set(ref(db, `rooms/${room}/members/someone-else`), { name: 'Bob' }), 'writing another member');
  await refused(remove(ref(db, `rooms/${room}/playback`)), 'deleting playback');
  await refused(remove(ref(db, `rooms/${room}`)), 'deleting an active Jam');
  await refused(update(ref(db), { [`rooms/${room}`]: null, [`activity/${room}`]: null }), 'deleting an active Jam with its activity');
  await refused(set(ref(db, `activity/${room}`), Date.now() - 41 * DAY), 'back-dating a Jam');
  await refused(set(ref(db, `activity/${code()}`), serverTimestamp()), 'activity for a Jam that does not exist');
});

await test('Only Jams unused for more than 40 days can be listed and deleted', async () => {
  const old = code();
  const young = code();
  const now = Date.now();
  await admin(`rooms/${old}`, { meta: { createdAt: now - 50 * DAY, createdBy: 'x' } });
  await admin(`activity/${old}`, now - 41 * DAY);
  await admin(`rooms/${young}`, { meta: { createdAt: now - 50 * DAY, createdBy: 'x' } });
  await admin(`activity/${young}`, now - 39 * DAY);

  await refused(get(query(ref(db, 'activity'), orderByValue(), endAt(now), limitToFirst(20))), 'listing recent Jams');
  await refused(get(query(ref(db, 'activity'), orderByValue(), endAt(now - 39 * DAY + 0.5), limitToFirst(20))), 'listing 39-day-old Jams');
  await refused(get(query(ref(db, 'activity'), orderByValue(), endAt(now - STALE - 3600000.5), limitToFirst(100))), 'listing more than 20 at once');
  await refused(get(ref(db, 'activity')), 'listing everything');
  const s = await get(query(ref(db, 'activity'), orderByValue(), endAt(now - STALE - 3600000.5), limitToFirst(20)));
  const keys = [];
  s.forEach((c) => { keys.push(c.key); });
  assert.ok(keys.includes(old), 'the 41-day-old Jam is listed');
  assert.ok(!keys.includes(young), 'the 39-day-old Jam is not listed');

  await refused(update(ref(db), { [`rooms/${young}`]: null, [`activity/${young}`]: null }), 'deleting a 39-day-old Jam');
  await refused(remove(ref(db, `rooms/${old}`)), 'deleting an old Jam but keeping its activity entry');
  await refused(remove(ref(db, `activity/${old}`)), 'deleting an activity entry but keeping its Jam');
  await allowed(update(ref(db), { [`rooms/${old}`]: null, [`activity/${old}`]: null }));
  assert.equal(await adminGet(`rooms/${old}`), null);
  assert.ok(await adminGet(`rooms/${young}`), 'the 39-day-old Jam is still there');
  await admin(`rooms/${young}`, null);
  await admin(`activity/${young}`, null);
});

await test('Song pictures may only come from YouTube and Spotify', async () => {
  const add = (thumb) => set(push(ref(db, `rooms/${room}/queue`)), { ...song, thumb });
  for (const ok of ['https://i.ytimg.com/vi/x/mqdefault.jpg', 'https://i.scdn.co/image/x', 'https://image-cdn-ak.spotifycdn.com/image/x']) {
    assert.equal(safeThumb(ok), ok);
    await allowed(add(ok));
  }
  for (const bad of ['https://tracker.example/a.png', 'https://i.ytimg.com.evil.example/a.png', 'https://i.ytimg.com@evil.example/a.png',
    'https://evil.example/https://i.ytimg.com/a.png', 'https://i.ytimg.com\\@evil.example/', 'http://i.ytimg.com/a.png', 'https://evilscdn.co/a.png', 'https://a.b/.scdn.co/x']) {
    assert.equal(safeThumb(bad), undefined, bad);
    await refused(add(bad), bad);
  }
});

await test("Nobody can add a song as someone else, but everyone can still move and remove everyone's songs", async () => {
  await refused(set(ref(db, `rooms/${room}/queue/f`), { ...song, addedBy: 'bob' }), 'a song in the name of another person');
  await admin(`rooms/${room}/queue/b`, { ...song, addedBy: 'bob', addedByName: 'Bob', thumb: 'https://old.example/a.png' });
  await allowed(update(ref(db, `rooms/${room}/queue/b`), { order: 7 }));
  await allowed(update(ref(db, `rooms/${room}/queue`), { 'b/order': 8 }));
  await refused(update(ref(db, `rooms/${room}/queue/b`), { addedByName: 'Eve' }), "changing the name on someone else's song");
  await allowed(remove(ref(db, `rooms/${room}/queue/b`)));
  await allowed(set(ref(db, `rooms/${room}/queue/m`), song));
  await allowed(update(ref(db, `rooms/${room}/queue`), { 'm/addedByName': null }));
});

await test('A Jam unused for more than 40 days can no longer be read or revived', async () => {
  const old = code();
  await admin(`rooms/${old}`, { meta: { createdAt: 1, createdBy: 'x' }, queue: { a: { ...song } } });
  await admin(`activity/${old}`, Date.now() - 39 * DAY);
  await allowed(get(ref(db, `rooms/${old}`)));
  await admin(`activity/${old}`, Date.now() - 41 * DAY);
  await refused(get(ref(db, `rooms/${old}`)), 'reading an expired Jam');
  await refused(set(ref(db, `activity/${old}`), serverTimestamp()), 'reviving an expired Jam');
  await allowed(update(ref(db), { [`rooms/${old}`]: null, [`activity/${old}`]: null }));
});

await test('What comes after the queue: only the switch and the mark on recommended songs', async () => {
  const at = (path) => ref(db, `rooms/${room}/${path}`);
  await allowed(set(at('settings'), { autoplay: true, since: 1 }));
  await refused(set(at('settings'), { autoplay: 'yes', since: 1 }), 'not a yes or no');
  await refused(set(at('settings'), { autoplay: true }), 'without a time');
  await refused(set(at('settings'), { autoplay: true, since: 1, junk: 1 }), 'unknown setting');
  await refused(remove(at('settings')), 'deleting the settings');
  await refused(set(ref(db, `rooms/${code()}/settings`), { autoplay: true, since: 1 }), 'settings of a Jam that does not exist');
  await allowed(set(at('queue/rec1'), { source: 'youtube', ref: 'x', order: 1, rec: true, addedAt: 1 }));
  await refused(set(at('queue/rec2'), { source: 'youtube', ref: 'x', order: 1, rec: 'x' }), 'a mark that is not a yes or no');
});

goOffline(db);
if (failures) { console.log(`\n${failures} rules test(s) failed`); process.exit(1); }
console.log('rules: all passed');
process.exit(0);
