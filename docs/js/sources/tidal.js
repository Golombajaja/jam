// TIDAL: third-party apps can't control the TIDAL app, and TIDAL's own developer
// player only plays 30-second previews. So TIDAL songs are started by hand:
// everyone opens the song in TIDAL and presses play when the shared countdown ends.

export function tidalUrl(ref) {
  return `https://tidal.com/browse/track/${encodeURIComponent(ref)}`;
}

export class TidalSource {
  constructor({ onStatus }) {
    this.cb = { onStatus };
    this.item = null;
    this.lastKey = '';
  }

  canPlay() {
    return { ok: true };
  }

  sync(item, expectedMs, playing) {
    this.item = item;
    let s;
    if (!playing) s = { kind: 'tidal-paused', text: 'Paused. Pause TIDAL too.' };
    else if (expectedMs < 0) {
      const secs = Math.ceil(-expectedMs / 1000);
      s = { kind: 'tidal-countdown', text: `Open the song in TIDAL now. Press play there in ${secs} s.`, countdown: secs, link: tidalUrl(item.ref) };
    } else if (expectedMs < 4000) s = { kind: 'tidal-go', text: 'Press play in TIDAL now!', link: tidalUrl(item.ref) };
    else if (item.durationMs) s = { kind: 'tidal-playing', text: 'Playing in TIDAL. The next song starts by itself.', link: tidalUrl(item.ref) };
    else s = { kind: 'tidal-playing', text: 'Playing in TIDAL. Tap Next when the song ends.', link: tidalUrl(item.ref) };
    const key = `${s.kind}:${s.countdown ?? ''}`;
    if (key !== this.lastKey) { this.lastKey = key; this.cb.onStatus(s); }
  }

  stop() {
    this.item = null;
    this.lastKey = '';
    this.cb.onStatus(null);
  }

  position() {
    return null;
  }
}
