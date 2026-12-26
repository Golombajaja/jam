// Keeps this phone's player in line with the shared timeline.
import { serverNow } from './backend.js';
import { expectedPosition, loopOf, nextItem } from './timeline.js';
import { later } from './ticker.js';
import { spotifyPlayableHere } from './spotifyAuth.js';

const TICK_MS = 500;
const MISSING_MS = 2000; // the playing song is gone from the queue for this long: move on
const END_GRACE_MS = 600; // let the player report "ended" itself before forcing the next song

export class Engine {
  constructor(room, sources, { onStatus, needMatch, spotifyConfigured, canMatch, searchesUsedUp }) {
    this.room = room;
    this.sources = sources;
    this.onStatus = onStatus;
    this.needMatch = needMatch || (() => {});
    this.spotifyConfigured = !!spotifyConfigured;
    this.canMatch = !!canMatch; // a YouTube key exists, so Spotify songs can fall back to YouTube
    this.searchesUsedUp = searchesUsedUp || (() => false);
    this.active = null;
    this.advancedFor = '';
    this.beatAt = Date.now();
    this.slack = 0;
    this.stopBeat = later(() => this.beat(), TICK_MS);
    this.statusBySource = {};
  }

  // Sources report status (e.g. "tap the video") through this.
  sourceStatus(name, status) {
    this.statusBySource[name] = status;
    this.emitStatus();
  }

  emitStatus() {
    const name = this.activeName;
    this.onStatus(name ? this.statusBySource[name] || this.blockStatus || this.note || null : null);
  }

  current() {
    const pb = this.room.data.playback;
    if (!pb || !pb.itemId || pb.ended) return { pb, item: null };
    return { pb, item: this.room.itemById(pb.itemId) };
  }

  // Browsers slow down the timers of a page in the background. `slack` is how late the next
  // look may come, so that nothing important is left to a timer that fires too late.
  beat() {
    this.stopBeat = later(() => this.beat(), TICK_MS);
    const gap = Date.now() - this.beatAt;
    this.beatAt = Date.now();
    this.slack = gap > TICK_MS + 150 ? Math.min(gap, 1000) : 0;
    this.tick();
  }

  tick() {
    const { pb, item } = this.current();
    this.stopWake?.();
    if (!item) {
      this.blockStatus = null;
      this.note = null;
      this.switchTo(null);
      this.onStatus(null); // e.g. a "looking for this song" message that no longer applies
      this.skipMissing(pb);
      return;
    }
    this.missing = null;
    const { name, play, can, note } = this.route(item);
    const src = this.sources[name];
    if (!src) {
      this.switchTo(null);
      this.onStatus(can.ok ? null : can);
      return;
    }
    this.switchTo(name);
    const expected = expectedPosition(pb, serverNow());
    this.blockStatus = can.ok ? null : can;
    this.note = note;
    if (can.ok) {
      src.slack = this.slack;
      if (this.handOver(pb, item, src, expected)) return;
      try {
        Promise.resolve(src.sync({ ...play, round: pb.round || 0 }, expected, !!pb.playing, pb.rev)).catch((e) => console.warn('sync failed', e));
      } catch (e) {
        console.warn('sync failed', e);
      }
      const waits = [src.wakeIn?.(expected, !!pb.playing), this.handOverIn].filter((x) => x != null);
      const wake = waits.length ? Math.min(...waits) : null;
      if (wake != null && wake < TICK_MS) this.stopWake = later(() => this.tick(), wake);
    }
    this.emitStatus();

    // Shared end-of-song detection from the timeline, so the Jam moves on even if
    // this phone can't play the song (e.g. no Spotify) or missed the "ended" event.
    const key = `${item.id}:${pb.rev}`;
    if (pb.playing && item.durationMs && expected >= item.durationMs + END_GRACE_MS && this.advancedFor !== key) {
      this.moveOn(key, () => this.room.songEnded(item.id, pb.rev));
    }
  }

  // The length that ends this item on every phone. The player knows it to the millisecond; the
  // stored one is rounded to seconds. Only where some phones play the song in Spotify, the
  // stored length of the Spotify song counts for all.
  realLength(item, src) {
    if (item.source === 'spotify' && this.spotifyConfigured) return 0;
    return src.lengthMs?.(item.id) || 0;
  }

  // A locked phone lets a page run only while it plays sound: iPhones put it to sleep soon
  // after the sound stops. So the next song is started while this one still sounds, just early
  // enough to be heard when this one ends. Each phone does that by itself.
  // Returns true if it moved on (everything is up to date then).
  handOver(pb, item, src, expected) {
    this.handOverIn = null;
    if (!pb.playing || this.activeName !== 'youtube') return false;
    // A looping song follows itself, also as the last one in the queue.
    const next = loopOf(pb, item.id) ? item : nextItem(this.room.queue, item.id);
    if (!next) return false; // nothing follows: let the song end
    const nextPlaysOn = this.route(next).name; // also looks up its YouTube version in good time
    const length = this.realLength(item, src);
    if (nextPlaysOn !== 'youtube' || !length || expected < length - 5000) return false;
    const key = `${item.id}:${pb.rev}`;
    if (this.advancedFor === key) return false;
    this.handOverIn = src.handOverIn(length - expected);
    if (this.handOverIn > Math.max(this.slack, 1)) return false; // under a millisecond is now
    src.loadNow = true;
    this.moveOn(key, () => this.room.songEnded(item.id, pb.rev, length));
    return this.room.data.playback?.rev !== pb.rev;
  }

  moveOn(key, change) {
    this.advancedFor = key;
    change().catch((e) => {
      console.warn('could not move on', e);
      setTimeout(() => { if (this.advancedFor === key) this.advancedFor = ''; }, 3000); // try again
    });
  }

  // Someone removed a song in the same moment as it started somewhere else. Without this,
  // the Jam would wait silently for a song that no longer exists.
  skipMissing(pb) {
    if (!pb?.itemId || pb.ended) { this.missing = null; return; }
    const key = `${pb.itemId}:${pb.rev}`;
    if (this.missing?.key !== key) this.missing = { key, since: Date.now() };
    else if (Date.now() - this.missing.since > MISSING_MS && this.advancedFor !== key) this.moveOn(key, () => this.room.advanceFrom(pb.itemId));
  }

  // Decides how this phone plays the item. A Spotify song on a phone without
  // Spotify Premium plays its matching YouTube version instead, on the same timeline.
  // A TIDAL song does so on every phone: TIDAL doesn't let other apps control its app, and
  // its developer player only plays 30-second previews.
  route(item) {
    if (item.source === 'tidal') {
      if (item.ytMatch && item.ytMatch !== 'none') {
        return {
          name: 'youtube',
          play: { ...item, ref: item.ytMatch },
          can: { ok: true },
          note: { kind: 'tidal-youtube', text: 'Playing the YouTube version of this TIDAL song.' },
        };
      }
      this.needMatch(item); // finds a version, or skips the song
      const text = this.searchesUsedUp()
        ? 'Jam can’t look up this TIDAL song right now because today’s searches are used up. Tap Next, or add it again as a YouTube link.'
        : 'Looking for the YouTube version of this song…';
      return { name: null, play: item, can: { ok: false, kind: 'tidal-nomatch', text }, note: null };
    }
    if (item.source !== 'spotify' || spotifyPlayableHere()) {
      const src = this.sources[item.source];
      const play = item.source === 'spotify' ? { ...item, next: this.followingSpotify(item) } : item;
      return { name: item.source, play, can: src ? src.canPlay(item) : { ok: false }, note: null };
    }
    const offer = this.spotifyConfigured ? { action: 'spotify-connect' } : {};
    if (item.ytMatch && item.ytMatch !== 'none') {
      return {
        name: 'youtube',
        play: { ...item, ref: item.ytMatch },
        can: { ok: true },
        note: { kind: 'fallback', text: this.spotifyConfigured
          ? 'Playing the YouTube version of this Spotify song (no Spotify Premium connected on this phone).'
          : 'Playing the YouTube version of this Spotify song.', ...offer },
      };
    }
    if (!this.canMatch || item.ytMatch === 'none') {
      const text = item.ytMatch === 'none'
        ? `No YouTube version of this song was found. ${this.spotifyConfigured ? 'Connect Spotify Premium to hear it.' : 'Tap Next, or add it again as a YouTube link.'}`
        : this.spotifyConfigured ? 'Connect Spotify (Premium) to hear this song.' : "This phone can't play Spotify songs.";
      return { name: 'spotify', play: item, can: { ok: false, kind: 'spotify-connect', text, ...offer }, note: null };
    }
    this.needMatch(item);
    if (this.searchesUsedUp()) {
      return {
        name: 'spotify',
        play: item,
        can: { ok: false, kind: 'spotify-nomatch', text: 'Jam can’t look up this Spotify song right now because today’s searches are used up. Tap Next, or add it again as a YouTube link.', ...offer },
        note: null,
      };
    }
    return {
      name: 'spotify',
      play: item,
      can: { ok: false, kind: 'spotify-nomatch', text: 'Looking for the YouTube version of this song…', ...offer },
      note: null,
    };
  }

  // The Spotify songs that directly follow this one in the queue. They are handed to
  // the Spotify app together, so it plays on by itself even when Jam is asleep in the
  // background (screen locked), and every phone stays on the same song. A looping song is
  // handed over as often as it repeats.
  followingSpotify(item) {
    const MAX = 24;
    const q = this.room.queue;
    const repeats = (x) => ({ once: 1, forever: MAX }[loopOf(this.room.data.playback, x.id)] || 0);
    const out = Array(repeats(item)).fill(item.ref);
    for (let i = q.findIndex((x) => x.id === item.id) + 1; i < q.length && out.length < MAX; i++) {
      if (q[i].unplayable) continue;
      if (q[i].source !== 'spotify') break;
      out.push(...Array(1 + repeats(q[i])).fill(q[i].ref));
    }
    return out.slice(0, MAX);
  }

  // A tap anywhere in Jam: let the YouTube player use it to start sound if it is waiting.
  kick() {
    if (this.activeName === 'youtube') this.sources.youtube.kick?.();
  }

  ended(itemId) {
    const { pb, item } = this.current();
    if (!item || item.id !== itemId) return;
    const key = `${item.id}:${pb.rev}`;
    if (this.advancedFor === key) return;
    // Only trust "ended" near the real end, not after a stray stop.
    const expected = expectedPosition(pb, serverNow());
    const length = this.activeName === 'youtube' ? this.realLength(item, this.sources.youtube) : 0;
    const near = length || item.durationMs;
    if (near ? expected < near - 5000 : expected < 5000) return;
    this.moveOn(key, () => this.room.songEnded(itemId, pb.rev, length));
  }

  switchTo(name) {
    if (this.activeName === name) return;
    if (this.activeName) this.sources[this.activeName].stop();
    this.activeName = name;
    this.emitStatus();
  }

  destroy() {
    this.stopBeat();
    this.stopWake?.();
    this.switchTo(null);
    for (const s of Object.values(this.sources)) s.destroy?.();
  }
}
