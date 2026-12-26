// Firebase connection: anonymous sign-in, server clock, room data.
import {
  initializeApp, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously, onAuthStateChanged, connectAuthEmulator,
  getDatabase, ref, get, set, update, remove, push, onValue, onDisconnect,
  runTransaction, connectDatabaseEmulator, serverTimestamp, query, orderByValue, endAt, limitToFirst,
} from '../vendor/firebase.mjs';
import { CONFIG } from './config.js';
import * as T from './timeline.js';
import { safeThumb } from './thumbs.js';
import { indexForAdded, keyAfter, upcoming } from './recommend.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

// A Jam nobody has opened for this long is deleted. database.rules.json enforces the same limit.
export const STALE_MS = 40 * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 6 * 60 * 60 * 1000;

let db, auth, uid;
let offset = 0;

export function serverNow() {
  return Date.now() + offset;
}

export function myUid() {
  return uid;
}

// Test mode: ?emu=host:port uses local Firebase emulators (database on that port, auth on 9099).
function emulatorHost() {
  // Kept for the tab's lifetime, so it survives the round trip through Spotify sign-in.
  const p = new URLSearchParams(location.search).get('emu') || sessionStorage.getItem('jam.emu');
  if (!p || !/^(127\.0\.0\.1|localhost):\d+$/.test(p)) return null;
  sessionStorage.setItem('jam.emu', p);
  return p;
}

export function backendConfigured() {
  return !!(CONFIG.firebase || emulatorHost());
}

export async function initBackend() {
  if (!db) connect();
  if (!uid) await signIn(); // also when an earlier try failed, e.g. without internet
}

function connect() {
  const emu = emulatorHost();
  const cfg = emu
    ? { apiKey: 'demo-key', projectId: 'demo-jam', databaseURL: `http://${emu}?ns=demo-jam-default-rtdb` }
    : CONFIG.firebase;
  const app = initializeApp(cfg);
  // No popup/redirect sign-in is used, so skip loading Google's sign-in helper scripts.
  auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
  db = getDatabase(app);
  if (emu) {
    const [h, port] = emu.split(':');
    connectDatabaseEmulator(db, h, Number(port));
    connectAuthEmulator(auth, `http://${h}:9099`, { disableWarnings: true });
  }
  onValue(ref(db, '.info/serverTimeOffset'), (s) => { offset = s.val() || 0; });
}

function signIn() {
  return new Promise((resolve, reject) => {
    const stop = onAuthStateChanged(auth, (u) => {
      if (u) { uid = u.uid; stop(); resolve(); }
    }, reject);
    signInAnonymously(auth).catch((e) => { stop(); reject(e); });
  });
}

export function onConnectionChange(cb) {
  return onValue(ref(db, '.info/connected'), (s) => cb(!!s.val()));
}

function newCode() {
  const a = new Uint32Array(6);
  crypto.getRandomValues(a);
  return Array.from(a, (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
}

// The room and its entry in `activity` (server time of the last visit) are written together.
// The rules refuse the write if the code is already taken, so a refusal just means "try another code".
export async function createRoom() {
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    try {
      await update(ref(db), {
        [`rooms/${code}/meta`]: { createdAt: serverNow(), createdBy: uid },
        [`activity/${code}`]: serverTimestamp(),
      });
    } catch {
      // Refused: the code is taken, or the database still has the rules from before Jams had
      // an activity entry. Those accept the Jam alone; the current rules refuse that.
      try { await createWithoutActivity(code); } catch { continue; }
    }
    cleanupOldRooms();
    return code;
  }
  throw new Error('Could not create a Jam. Please try again.');
}

async function createWithoutActivity(code) {
  const res = await runTransaction(ref(db, `rooms/${code}/meta`), (cur) => (cur ? undefined : { createdAt: serverNow(), createdBy: uid }), { applyLocally: false });
  if (!res.committed) throw new Error('code taken');
}

// Free clean-up without a server: whenever someone starts a Jam, their phone deletes up to
// 20 Jams that nobody has opened for more than 40 days. The rules only let anyone list and
// delete those, so active Jams stay private and can't be deleted this way.
export async function cleanupOldRooms() {
  try {
    // An hour of slack for clock differences. The extra half millisecond is needed: the rules
    // compare this number with `now`, and the database only compares a query bound with it
    // when the bound is not a whole number.
    const cutoff = Math.floor(serverNow()) - STALE_MS - 60 * 60 * 1000 - 0.5;
    const old = await get(query(ref(db, 'activity'), orderByValue(), endAt(cutoff), limitToFirst(20)));
    const jobs = [];
    old.forEach((c) => {
      if (CODE_RE.test(c.key)) jobs.push(update(ref(db), { [`rooms/${c.key}`]: null, [`activity/${c.key}`]: null }).catch(() => {}));
    });
    await Promise.all(jobs);
    return jobs.length;
  } catch {
    return 0; // best-effort: never let clean-up get in the way of starting a Jam
  }
}

export async function roomExists(code) {
  try {
    const s = await get(ref(db, `rooms/${code}/meta`));
    return s.exists();
  } catch (e) {
    // The rules close a Jam once it is due for deletion, even before it has been deleted.
    if (/permission[_ ]denied/i.test(`${e?.code} ${e?.message}`)) return false;
    throw e;
  }
}

// The rules refuse a whole song if one of its details is over their limits, so keep within them.
function withinLimits(meta) {
  const out = { ...meta, thumb: safeThumb(meta.thumb) };
  for (const k of ['title', 'artist']) if (out[k]) out[k] = String(out[k]).slice(0, 200);
  if (!(out.durationMs > 0 && out.durationMs < 86400000)) delete out.durationMs;
  return out;
}

// --- one room session -------------------------------------------------------

export class Room {
  constructor(code) {
    this.code = code;
    this.base = `rooms/${code}`;
    this.data = { queue: {}, members: {}, playback: null, settings: null };
    this.queue = [];
    this.unsubs = [];
    this.lastOrder = new Map(); // where each song was, also after it was removed
    this.loaded = new Promise((resolve) => { this.setLoaded = resolve; }); // first queue and playback received
  }

  r(path = '') {
    return ref(db, path ? `${this.base}/${path}` : this.base);
  }

  async join(name, services = {}) {
    this.name = name;
    this.services = services;
    const memberRef = this.r(`members/${uid}`);
    // Re-register on every reconnect; drop out automatically when the connection closes.
    const register = async () => {
      try {
        const armed = onDisconnect(memberRef).remove();
        const listed = set(memberRef, { name: this.name, joinedAt: serverNow(), ...this.services });
        await Promise.all([armed, listed]);
      } catch (e) { console.warn('could not join the member list', e); }
    };
    let online = false;
    this.unsubs.push(onConnectionChange((connected) => {
      online = connected;
      if (!connected) return;
      register();
      this.touch();
    }));
    // After switching from Wi-Fi to mobile data, the server notices the end of the old
    // connection up to a minute later and then takes this person off the list, although
    // they are back. Whoever is still here signs up again.
    this.unsubs.push(onValue(memberRef, (s) => { if (online && !s.exists()) register(); }));
    // Keep the Jam marked as in use while this phone has it open.
    const timer = setInterval(() => this.touch(), TOUCH_EVERY_MS);
    this.unsubs.push(() => clearInterval(timer));
  }

  // Records "someone used this Jam just now", which keeps it from being cleaned up.
  touch() {
    return set(ref(db, `activity/${this.code}`), serverTimestamp()).catch(() => {});
  }

  async setServices(services) {
    this.services = { ...this.services, ...services };
    await update(this.r(`members/${uid}`), services);
  }

  subscribe(cb) {
    const waiting = new Set(['queue', 'playback']);
    const handlers = ['queue', 'members', 'playback', 'settings'].map((key) =>
      onValue(this.r(key), (s) => {
        this.data[key] = s.val();
        if (key === 'queue') {
          for (const it of Object.values(this.data.queue || {})) it.thumb = safeThumb(it.thumb);
          this.queue = T.sortedQueue(this.data.queue);
          for (const q of this.queue) this.lastOrder.set(q.id, q.order);
        }
        if (waiting.delete(key) && !waiting.size) this.setLoaded();
        cb(this.data, key);
      }));
    this.unsubs.push(...handlers);
  }

  async leave() {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    // Sent together without waiting for each other, so leaving also works while offline.
    const jobs = [onDisconnect(this.r(`members/${uid}`)).cancel(), remove(this.r(`members/${uid}`))];
    // Someone who leaves takes their name with them; their songs stay.
    const mine = this.queue.filter((q) => q.addedBy === uid && q.addedByName);
    if (mine.length) jobs.push(update(this.r('queue'), Object.fromEntries(mine.map((q) => [`${q.id}/addedByName`, null]))));
    await Promise.all(jobs);
  }

  itemById(id) {
    return this.queue.find((q) => q.id === id) || null;
  }

  // Runs a timeline transition atomically, so two phones pressing at once stay consistent.
  async transition(fn) {
    const res = await runTransaction(this.r('playback'), (pb) => {
      const out = T.carryLoops(pb, fn(pb, serverNow()));
      return out === null ? undefined : out;
    });
    return res.committed;
  }

  async addItem(item, { playNext = false } = {}) {
    await this.loaded; // a song shared from another app is added right after joining: wait for the queue
    const pbNow = this.data.playback;
    const order = playNext && pbNow?.itemId
      ? T.orderAfterCurrent(this.queue, pbNow.itemId)
      // What people add plays before the recommended songs waiting at the end.
      : T.orderAt(this.queue, indexForAdded(this.queue, pbNow?.itemId)) ?? T.orderAtEnd(this.queue);
    const newRef = push(this.r('queue'));
    const clean = Object.fromEntries(Object.entries({
      ...withinLimits(item), order, addedBy: uid, addedByName: this.name, addedAt: serverNow(),
    }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    await set(newRef, clean);
    this.touch();
    // Nothing playing (new Jam, or the queue had ended)? Start the new song.
    await this.transition((pb, now) =>
      (!pb || !pb.itemId || pb.ended ? T.startItem(newRef.key, now, pb?.rev || 0, uid) : null));
    return newRef.key;
  }

  // --- after the queue: recommended songs, or silence. One setting for the whole Jam.

  // A Jam without the setting gets it from the first phone that opens it. Returns false if the
  // database refuses it, because it still has the rules from before recommendations existed.
  async ensureSettings() {
    await this.loaded;
    try {
      await runTransaction(this.r('settings'), (cur) => (cur ? undefined : { autoplay: true, since: serverNow() }), { applyLocally: false });
      return true;
    } catch (e) {
      if (/permission[_ ]denied/i.test(`${e?.code} ${e?.message}`)) return false;
      throw e;
    }
  }

  // Switched off, recommended songs that haven't played yet leave the queue in the same moment.
  async setAutoplay(autoplay) {
    const waiting = autoplay ? [] : upcoming(this.queue, this.data.playback?.itemId).filter((q) => q.rec);
    await update(this.r(), {
      settings: { autoplay, since: serverNow() },
      ...Object.fromEntries(waiting.map((q) => [`queue/${q.id}`, null])),
    });
  }

  // Someone is still listening: count the recommended songs from here again.
  keepRecommending() {
    return this.setAutoplay(true);
  }

  // Adds a recommended song after `lastId`. Every phone uses the same key for that place, so
  // when several try at the same moment the database takes only one. Returns whether it was this one.
  async addRecommended(song, lastId) {
    const last = this.queue[this.queue.length - 1];
    if (!last || last.id !== lastId || !this.data.settings?.autoplay) return false;
    const key = keyAfter(lastId);
    const item = Object.fromEntries(Object.entries({
      ...withinLimits(song), order: last.order + 1, rec: true, addedAt: serverNow(),
    }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const res = await runTransaction(this.r(`queue/${key}`), (cur) => (cur ? undefined : item), { applyLocally: false });
    if (!res.committed) return false;
    this.touch();
    if (!this.data.settings?.autoplay) await remove(this.r(`queue/${key}`)); // switched off in the same moment
    return true;
  }

  // The queue ended before the recommended song was there: play it now, once.
  startAfterEnd(id) {
    return this.transition((pb, now) => (pb?.ended ? T.startItem(id, now, pb.rev || 0, uid) : null));
  }

  async moveNext(id) {
    const cur = this.data.playback?.itemId;
    if (!cur || cur === id) return;
    const others = this.queue.filter((q) => q.id !== id);
    const i = others.findIndex((q) => q.id === cur);
    await this.moveTo(id, i < 0 ? others.length : i + 1);
  }

  // Move a song to position `index` (0 = top) of the shared queue, for everyone.
  async moveTo(id, index) {
    if (!this.itemById(id)) return;
    const others = this.queue.filter((q) => q.id !== id);
    const order = T.orderAt(others, index);
    if (order !== null) {
      await update(this.r(`queue/${id}`), { order });
      return;
    }
    // no room left between the neighbours: renumber the whole queue 1, 2, 3, ...
    const ids = others.map((q) => q.id);
    ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id);
    await update(this.r('queue'), Object.fromEntries(ids.map((x, i) => [`${x}/order`, i + 1])));
  }

  async removeItem(id) {
    if (this.data.playback?.itemId === id) await this.advanceFrom(id);
    await remove(this.r(`queue/${id}`));
    if (T.loopOf(this.data.playback, id)) await this.setLoop(id, null);
  }

  playItem(id) {
    if (!this.itemById(id)) return Promise.resolve(false); // someone just removed it
    return this.transition((pb, now) => T.startItem(id, now, pb?.rev || 0, uid));
  }

  togglePlay() {
    return this.transition((pb, now) => (pb?.playing ? T.pause(pb, now, uid) : T.play(pb, now, uid)));
  }

  playNow() {
    return this.transition((pb, now) => T.play(pb, now, uid));
  }

  seekTo(ms) {
    return this.transition((pb, now) => T.seek(pb, ms, now, uid));
  }

  next() {
    const pb = this.data.playback;
    // Two people often press Next for the same song a moment apart. If someone else's press has
    // just brought up a new song that hasn't even begun, this press was meant for the old one.
    if (pb && T.justStartedBySomeoneElse(pb, serverNow(), uid)) return Promise.resolve(false);
    return pb?.itemId ? this.advanceFrom(pb.itemId) : Promise.resolve(false);
  }

  prev() {
    return this.transition((pb, now) => T.previous(pb, this.queue, now, uid));
  }

  // lengthMs: see T.advance. Only for a song that plays to its end.
  advanceFrom(itemId, lengthMs = 0, step = T.advance) {
    return this.transition((pb, now) => {
      let queue = this.queue;
      // The song was removed: carry on from the place in the queue where it was.
      if (!this.itemById(itemId) && this.lastOrder.has(itemId)) {
        queue = T.sortedQueue({ ...this.data.queue, [itemId]: { order: this.lastOrder.get(itemId) } });
      }
      return step(pb, queue, itemId, now, uid, lengthMs);
    });
  }

  // The song plays to its end (in the playback with this `rev`): it repeats if it loops.
  songEnded(itemId, rev, lengthMs = 0) {
    if (!this.itemById(itemId)) return this.advanceFrom(itemId, lengthMs); // someone just removed it
    return this.transition((pb, now) => T.songEnded(pb, this.queue, itemId, rev, now, uid, lengthMs));
  }

  setLoop(itemId, loop) {
    return this.transition((pb) => T.setLoop(pb, itemId, loop));
  }

  async markUnplayable(itemId, reason) {
    if (this.itemById(itemId)) await update(this.r(`queue/${itemId}`), { unplayable: reason || 'unplayable' });
    await this.advanceFrom(itemId, 0, T.skipUnplayable);
  }

  setMatch(itemId, ytMatch) {
    if (!this.itemById(itemId)) return Promise.resolve();
    return update(this.r(`queue/${itemId}`), { ytMatch });
  }

  // Fill in title/artist/duration that the phone adding the song couldn't look up.
  async fillMeta(itemId, meta) {
    const item = this.itemById(itemId);
    if (!item) return;
    const patch = {};
    const found = withinLimits(meta);
    for (const k of ['title', 'artist', 'thumb', 'durationMs']) {
      if (found[k] && !item[k]) patch[k] = found[k];
    }
    if (Object.keys(patch).length) await update(this.r(`queue/${itemId}`), patch);
  }
}
