// Keeps this phone's player in line with the shared timeline.
import { serverNow } from './backend.js';
import { expectedPosition } from './timeline.js';

const TICK_MS = 500;
const END_GRACE_MS = 600; // let the player report "ended" itself before forcing the next song

export class Engine {
  constructor(room, sources, { onStatus }) {
    this.room = room;
    this.sources = sources;
    this.onStatus = onStatus;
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
    this.onStatus(name ? this.statusBySource[name] || this.blockStatus || null : null);
  }

  current() {
    const pb = this.room.data.playback;
    if (!pb || !pb.itemId || pb.ended) return { pb, item: null };
    return { pb, item: this.room.itemById(pb.itemId) };
  }

  tick() {
    const { pb, item } = this.current();
    if (!item) { this.switchTo(null); return; }
    const src = this.sources[item.source];
    if (!src) { this.switchTo(null); return; }
    this.switchTo(item.source);
    const expected = expectedPosition(pb, serverNow());
    const can = src.canPlay(item);
    this.blockStatus = can.ok ? null : can;
    if (can.ok) {
      Promise.resolve(src.sync(item, expected, !!pb.playing)).catch((e) => console.warn('sync failed', e));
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

  ended(itemId) {
    const { pb, item } = this.current();
    if (!item || item.id !== itemId) return;
    const key = `${item.id}:${pb.rev}`;
    if (this.advancedFor === key) return;
    // Only trust "ended" near the real end, not after a stray stop.
    const expected = expectedPosition(pb, serverNow());
    if (item.durationMs && expected < item.durationMs - 5000) return;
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
