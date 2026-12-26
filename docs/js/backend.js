// Firebase connection: anonymous sign-in, server clock, room data.
import {
  initializeApp, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously, onAuthStateChanged, connectAuthEmulator,
  getDatabase, ref, get, set, update, remove, push, onValue, onDisconnect,
  runTransaction, connectDatabaseEmulator,
} from '../vendor/firebase.mjs';
import { CONFIG } from './config.js';
import * as T from './timeline.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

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

export async function createRoom() {
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const r = ref(db, `rooms/${code}/meta`);
    const res = await runTransaction(r, (cur) => (cur ? undefined : { createdAt: serverNow(), createdBy: uid }));
    if (res.committed) return code;
  }
  throw new Error('Could not create a Jam. Please try again.');
}

export async function roomExists(code) {
  const s = await get(ref(db, `rooms/${code}/meta`));
  return s.exists();
}

// --- one room session -------------------------------------------------------

export class Room {
  constructor(code) {
    this.code = code;
    this.base = `rooms/${code}`;
    this.data = { queue: {}, members: {}, playback: null };
    this.queue = [];
    this.unsubs = [];
  }

  r(path = '') {
    return ref(db, path ? `${this.base}/${path}` : this.base);
  }

  async join(name, services = {}) {
    this.name = name;
    this.services = services;
    const memberRef = this.r(`members/${uid}`);
    // Re-register on every reconnect; drop out automatically when the connection closes.
    this.unsubs.push(onConnectionChange(async (connected) => {
      if (!connected) return;
      await onDisconnect(memberRef).remove();
      await set(memberRef, { name: this.name, joinedAt: serverNow(), ...this.services });
    }));
  }

  async setServices(services) {
    this.services = { ...this.services, ...services };
    await update(this.r(`members/${uid}`), services);
  }

  subscribe(cb) {
    const handlers = ['queue', 'members', 'playback'].map((key) =>
      onValue(this.r(key), (s) => {
        this.data[key] = s.val();
        if (key === 'queue') this.queue = T.sortedQueue(this.data.queue);
        cb(this.data, key);
      }));
    this.unsubs.push(...handlers);
  }

  async leave() {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    await onDisconnect(this.r(`members/${uid}`)).cancel?.();
    await remove(this.r(`members/${uid}`));
  }

  itemById(id) {
    return this.queue.find((q) => q.id === id) || null;
  }

  // Runs a timeline transition atomically, so two phones pressing at once stay consistent.
  async transition(fn) {
    const res = await runTransaction(this.r('playback'), (pb) => {
      const out = fn(pb, serverNow());
      return out === null ? undefined : out;
    });
    return res.committed;
  }

  async addItem(item, { playNext = false } = {}) {
    const pbNow = this.data.playback;
    const order = playNext && pbNow?.itemId
      ? T.orderAfterCurrent(this.queue, pbNow.itemId)
      : T.orderAtEnd(this.queue);
    const newRef = push(this.r('queue'));
    const clean = Object.fromEntries(Object.entries({
      ...item, order, addedBy: uid, addedByName: this.name, addedAt: serverNow(),
    }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    await set(newRef, clean);
    // Nothing playing (new Jam, or the queue had ended)? Start the new song.
    await this.transition((pb, now) =>
      (!pb || !pb.itemId || pb.ended ? T.startItem(newRef.key, now, pb?.rev || 0, uid, T.leadFor(item)) : null));
    return newRef.key;
  }

  async moveNext(id) {
    const cur = this.data.playback?.itemId;
    if (!cur || cur === id) return;
    const others = this.queue.filter((q) => q.id !== id);
    await update(this.r(`queue/${id}`), { order: T.orderAfterCurrent(others, cur) });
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
  }

  playItem(id) {
    return this.transition((pb, now) => T.startItem(id, now, pb?.rev || 0, uid, T.leadFor(this.itemById(id))));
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
    const id = this.data.playback?.itemId;
    return id ? this.advanceFrom(id) : Promise.resolve(false);
  }

  prev() {
    return this.transition((pb, now) => T.previous(pb, this.queue, now, uid));
  }

  advanceFrom(itemId) {
    return this.transition((pb, now) => T.advance(pb, this.queue, itemId, now, uid));
  }

  async markUnplayable(itemId, reason) {
    await update(this.r(`queue/${itemId}`), { unplayable: reason || 'unplayable' });
    await this.advanceFrom(itemId);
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
    for (const k of ['title', 'artist', 'thumb', 'durationMs']) {
      if (meta[k] && !item[k]) patch[k] = meta[k];
    }
    if (Object.keys(patch).length) await update(this.r(`queue/${itemId}`), patch);
  }
}
