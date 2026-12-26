// Keeps this phone's player in line with the shared timeline.
import { serverNow } from './backend.js';
import { expectedPosition } from './timeline.js';
import { spotifyPlayableHere } from './spotifyAuth.js';

const TICK_MS = 500;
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
    this.timer = setInterval(() => this.tick(), TICK_MS);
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

  tick() {
    const { pb, item } = this.current();
    if (!item) { this.switchTo(null); return; }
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
      Promise.resolve(src.sync(play, expected, !!pb.playing, pb.rev)).catch((e) => console.warn('sync failed', e));
    }
    this.emitStatus();

    // Shared end-of-song detection from the timeline, so the Jam moves on even if
    // this phone can't play the song (e.g. no Spotify) or missed the "ended" event.
    const key = `${item.id}:${pb.rev}`;
    if (pb.playing && item.durationMs && expected >= item.durationMs + END_GRACE_MS && this.advancedFor !== key) {
      this.advancedFor = key;
      this.room.advanceFrom(item.id);
    }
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
  // background (screen locked), and every phone stays on the same song.
  followingSpotify(item) {
    const q = this.room.queue;
    const out = [];
    for (let i = q.findIndex((x) => x.id === item.id) + 1; i < q.length && out.length < 24; i++) {
      if (q[i].unplayable) continue;
      if (q[i].source !== 'spotify') break;
      out.push(q[i].ref);
    }
    return out;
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
    if (item.durationMs ? expected < item.durationMs - 5000 : expected < 5000) return;
    this.advancedFor = key;
    this.room.advanceFrom(itemId);
  }

  switchTo(name) {
    if (this.activeName === name) return;
    if (this.activeName) this.sources[this.activeName].stop();
    this.activeName = name;
    this.emitStatus();
  }

  destroy() {
    clearInterval(this.timer);
    this.switchTo(null);
  }
}
