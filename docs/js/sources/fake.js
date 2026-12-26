// Test-only source: a simulated player with its own clock, start latency and
// imperfect seeking, used by the automated tests (?test=1). Never shown to people.
export class FakeSource {
  constructor({ onEnded, onMeta }) {
    this.cb = { onEnded, onMeta };
    this.item = null;
    this.playing = false;
    this.base = 0;      // position at wall time `since`
    this.since = 0;
    this.seeks = 0;
    window.__fake = this;
  }

  canPlay() { return { ok: true }; }

  pos() { return this.playing ? this.base + (performance.now() - this.since) : this.base; }

  set(pos, playing) { this.base = pos; this.since = performance.now(); this.playing = playing; }

  sync(item, expectedMs, playing) {
    const dur = Number(item.ref.split(':')[1] || 60000);
    if (!this.item || this.item.id !== item.id || this.item.round !== item.round) {
      this.item = item; this.endedSent = false; this.set(0, false);
      if (!item.durationMs) this.cb.onMeta(item.id, { title: `Fake ${item.ref}`, durationMs: dur });
    }
    if (!playing || expectedMs < 0) { this.set(Math.max(0, playing ? 0 : expectedMs), false); return; }
    const p = this.pos();
    if (p >= dur) { this.set(dur, false); if (!this.endedSent) { this.endedSent = true; this.cb.onEnded(item.id); } return; }
    if (!this.playing || Math.abs(p - expectedMs) > 300) {
      this.seeks++;
      // simulate a seek that lands 0–80 ms late
      this.set(expectedMs + Math.random() * 80, true);
    }
  }

  stop() { this.item = null; this.set(0, false); }
  position() { return this.item ? this.pos() : null; }
}
