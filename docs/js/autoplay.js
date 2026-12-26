// Keeps the Jam going with recommended songs, if the Jam's switch says so.
//
// Every phone runs this, but only one looks for songs: the first in the member list. The others
// step in one after the other if nothing arrives, e.g. because that phone is locked. Should two
// still find a song at the same moment, the database accepts one (Room.addRecommended).
import * as T from './timeline.js';
import { songsMissing, upcoming, inARow, REST_AFTER } from './recommend.js';

const CHECK_MS = 2000;
const TURN_MS = 20000;       // how long the next phone waits for the one before it
const TURN_ENDED_MS = 8000;  // the same while there is silence
const RETRY_MS = 60000;
const FORGOTTEN_MS = 120000; // the last song ended this long ago without anyone here: stay silent

export class Autoplay {
  // findSongs({ queue, removed }) → { songs: [ready to play], problem: '' | 'searches' | 'nothing' | 'offline' }
  constructor(room, { findSongs, serverNow, myUid, onState }) {
    Object.assign(this, { room, findSongs, serverNow, myUid, onState });
    this.state = '';
    this.ready = [];
    this.removed = new Map(); // recommended songs someone took out: don't suggest them again
    this.known = new Map();
    this.retryAt = 0;
    this.timer = setInterval(() => this.check(), CHECK_MS);
  }

  destroy() {
    this.gone = true;
    clearInterval(this.timer);
  }

  // The switch was just turned on here, or someone tapped "Keep playing".
  wanted() {
    this.live = this.room.data.playback?.itemId;
    this.retryAt = 0;
    this.check();
  }

  say(state) {
    if (this.state === state || this.gone) return;
    this.state = state;
    this.onState(state);
  }

  watchRemovals() {
    const now = new Map(this.room.queue.filter((q) => q.rec).map((q) => [q.id, q]));
    for (const [id, q] of this.known) if (!now.has(id)) this.removed.set(`${q.title}|${q.artist}`, q);
    this.known = now;
  }

  // Is anyone here really listening, or was an old Jam just opened again?
  listening(pb) {
    const item = this.room.itemById(pb.itemId);
    const late = item?.durationMs ? T.expectedPosition(pb, this.serverNow()) - item.durationMs : 0;
    if (!pb.ended && pb.playing && late < FORGOTTEN_MS) this.live = pb.itemId;
    return this.live === pb.itemId && (pb.playing || pb.ended);
  }

  check() {
    const { room } = this;
    const { playback: pb, settings, members } = room.data;
    this.watchRemovals();
    if (this.gone || !settings?.autoplay || !pb?.itemId || T.loopsForever?.(pb)) { this.since = 0; this.say(''); return; }
    const heard = this.listening(pb);
    const missing = songsMissing(room.queue, pb.itemId);
    const next = upcoming(room.queue, pb.itemId)[0];
    if (pb.ended && next && heard) { room.startAfterEnd(next.id).catch((e) => console.warn(e)); return; }
    if (!missing || !heard) { this.since = 0; this.say(''); return; }
    if (inARow(room.queue, settings.since) >= REST_AFTER) { this.say('rest'); return; }

    const anchor = room.queue[room.queue.length - 1].id;
    if (!this.since || this.anchor !== anchor) { this.since = Date.now(); this.anchor = anchor; }
    const place = Math.max(0, Object.keys(members || {}).sort().indexOf(this.myUid()));
    const turn = this.since + place * (pb.ended ? TURN_ENDED_MS : TURN_MS);
    if (this.busy || Date.now() < turn || Date.now() < this.retryAt) return;
    this.busy = true;
    this.add(anchor).catch((e) => { console.warn('no recommendation', e); this.fail('offline'); })
      .finally(() => { this.busy = false; if (!this.retryAt || Date.now() > this.retryAt) setTimeout(() => !this.gone && this.check(), 0); });
  }

  fail(problem) {
    this.retryAt = Date.now() + RETRY_MS;
    this.say(problem);
  }

  // What the recommendations are based on. When that changes, songs found earlier no longer fit.
  basis() {
    return this.room.queue.filter((q) => !q.rec && !q.unplayable).map((q) => q.id).slice(-6).join();
  }

  async add(anchor) {
    const basis = this.basis();
    if (this.readyFor !== basis) this.ready = [];
    if (!this.ready.length) {
      if (this.state !== 'searches') this.say('looking');
      const { songs, problem } = await this.findSongs({ queue: this.room.queue, removed: [...this.removed.values()] });
      if (this.gone) return;
      if (this.basis() !== basis) return; // someone added a song meanwhile: look again if still needed
      if (!songs.length) { this.fail(problem || 'nothing'); return; }
      this.ready = songs;
      this.readyFor = basis;
    }
    const here = new Set(this.room.queue.map((q) => q.ref));
    this.ready = this.ready.filter((s) => !here.has(s.ref));
    const song = this.ready[0];
    if (!song) return;
    const pb = this.room.data.playback;
    if (!songsMissing(this.room.queue, pb?.itemId)) return; // no longer needed
    if (await this.room.addRecommended(song, anchor)) this.ready.shift();
    this.retryAt = 0;
    this.say('');
  }
}
