// YouTube: plays inside the app through the official IFrame Player API.
//
// Smoothness rules (every seek makes a phone rebuffer, which is what "lag" is):
//  - Never send a second play/seek while the first one is still taking effect.
//  - Judge drift from the median of several samples, not one noisy reading.
//  - Small drift is ignored. Medium drift is fixed by playing slightly faster or
//    slower for a few seconds (inaudible, no rebuffering). Only large drift seeks.
//  - Each phone learns how long it takes to start after play/seek, and sends the
//    command that much early, so it lands on time instead of needing another fix.
//
// One player instance is kept for the whole session: on iPhone, once a person
// has tapped the video, later songs can start without another tap.

const IGNORE_MS = 120;        // drift below this is left alone
const SEEK_MS = 1500;         // drift above this is fixed by seeking
const SETTLE_MS = 2500;       // after a start or seek, wait this long before judging drift
const BLOCKED_AFTER_MS = 3500; // play() had no effect: the phone wants a tap
const SAMPLES = 5;
const MAX_LEAD_MS = 3000;

let apiPromise;
function loadApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(window.YT); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { apiPromise = null; reject(new Error('YouTube could not be loaded.')); };
      document.head.appendChild(s);
    });
  }
  return apiPromise;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

export class YouTubeSource {
  constructor({ mount, onEnded, onMeta, onUnplayable, onStatus }) {
    this.mount = mount;
    this.cb = { onEnded, onMeta, onUnplayable, onStatus };
    this.player = null;
    this.ready = null;
    this.item = null;
    this.blocked = false;
    this.metaSent = new Set();
    this.lead = Number(localStorage.getItem('jam.yt.lead')) || 400; // learned start delay of this phone
    this.resetItem();
  }

  resetItem() {
    this.phase = 'idle';      // idle | starting | playing
    this.commandAt = 0;       // when the last play/seek was sent
    this.settleUntil = 0;
    this.samples = [];
    this.rate = 1;
    this.rateUntil = 0;
    this.cuedAt = 0;
    this.measureLead = false;
    this.corrections = 0;
    this.pendingLoad = false;
  }

  canPlay() {
    return { ok: true };
  }

  async ensurePlayer(videoId) {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const YT = await loadApi();
      const host = document.createElement('div');
      this.mount.replaceChildren(host);
      await new Promise((resolve) => {
        this.player = new YT.Player(host, {
          width: '100%',
          height: '100%',
          videoId,
          playerVars: { playsinline: 1, controls: 0, disablekb: 1, rel: 0, fs: 0, iv_load_policy: 3, modestbranding: 1 },
          events: {
            onReady: () => resolve(),
            onStateChange: (e) => this.onState(e.data),
            onError: (e) => this.onError(e.data),
          },
        });
      });
      this.loadedId = videoId;
      this.cuedAt = 0;
    })();
    return this.ready;
  }

  onState(state) {
    const YT = window.YT;
    if (state === YT.PlayerState.PLAYING) {
      this.setBlocked(false);
      this.sendMeta();
      if (this.phase === 'starting') {
        this.phase = 'playing';
        this.playingSince = Date.now();
        this.quickChecked = false;
        this.settleUntil = Date.now() + SETTLE_MS;
        this.samples = [];
        this.measureLead = true;
      }
    }
    if (state === YT.PlayerState.ENDED && this.item) this.cb.onEnded(this.item.id);
  }

  onError(code) {
    if (!this.item) return;
    // Ignore a late error from a video that was already replaced.
    const vid = this.player?.getVideoData?.()?.video_id;
    if (vid && vid !== this.item.ref) return;
    const reason = code === 101 || code === 150
      ? "The owner doesn't allow this video outside YouTube."
      : 'This video is unavailable.';
    this.cb.onUnplayable(this.item.id, reason);
  }

  sendMeta() {
    if (!this.item || this.metaSent.has(this.item.id)) return;
    const data = this.player.getVideoData?.() || {};
    const dur = this.player.getDuration?.() || 0;
    if (!dur) return;
    this.metaSent.add(this.item.id);
    this.cb.onMeta(this.item.id, {
      title: data.title || undefined,
      artist: data.author || undefined,
      durationMs: Math.round(dur * 1000),
    });
  }

  setBlocked(b) {
    if (this.blocked === b) return;
    this.blocked = b;
    this.cb.onStatus(b ? { kind: 'tap-video', text: 'Tap the video once to turn on sound sync.' } : null);
  }

  isAudible() {
    const YT = window.YT;
    const st = this.player?.getPlayerState?.();
    return st === YT?.PlayerState.PLAYING || st === YT?.PlayerState.BUFFERING;
  }

  endedState() {
    return this.player?.getPlayerState?.() === window.YT?.PlayerState.ENDED;
  }

  setRate(r) {
    if (this.rate === r) return;
    this.rate = r;
    this.player.setPlaybackRate?.(r);
  }

  // Closest available speeds just above and below 1 (YouTube offers 0.05 steps on most players).
  nudgeRates() {
    const rates = this.player.getAvailablePlaybackRates?.() || [];
    const up = rates.filter((r) => r > 1 && r <= 1.25).sort((a, b) => a - b)[0];
    const down = rates.filter((r) => r < 1 && r >= 0.75).sort((a, b) => b - a)[0];
    return { up, down };
  }

  cue(videoId, ms) {
    this.loadedId = videoId;
    this.cuedAt = ms;
    this.player.cueVideoById({ videoId, startSeconds: ms / 1000 });
  }

  // Sends play (from a cued/paused state) aimed at landing on `expectedMs` after this phone's start delay.
  start(expectedMs, state) {
    const YT = window.YT;
    const target = Math.max(0, expectedMs + this.lead);
    const cuedRightThere = (state === YT.PlayerState.CUED || state === YT.PlayerState.UNSTARTED)
      && Math.abs(this.cuedAt - Math.max(0, expectedMs)) < 300 && expectedMs < 0;
    if (!cuedRightThere) this.player.seekTo(target / 1000, true);
    this.player.playVideo();
    this.phase = 'starting';
    this.commandAt = Date.now();
    this.setRate(1);
  }

  // Called about twice a second and whenever the shared state changes.
  async sync(item, expectedMs, playing) {
    this.mount.hidden = false;
    if (!this.item || this.item.id !== item.id || this.item.ref !== item.ref) {
      const wasPlaying = !!this.item && this.isAudible();
      this.item = item;
      this.resetItem();
      await this.ensurePlayer(item.ref);
      if (this.item !== item) return;
      // Moving on from a song while the Jam plays (often with the screen locked): don't cue,
      // which stops the player. Load the next video at its start moment instead, which
      // plays it straight away without needing a tap.
      this.pendingLoad = playing && (wasPlaying || document.hidden || this.endedState());
      if (!this.pendingLoad && (this.loadedId !== item.ref || Math.abs(this.cuedAt - Math.max(0, expectedMs)) > 300)) {
        this.cue(item.ref, Math.max(0, expectedMs));
      }
    }
    if (this.pendingLoad) {
      if (!playing) { this.pendingLoad = false; this.cue(item.ref, Math.max(0, expectedMs)); return; }
      if (expectedMs < -this.lead) return; // the previous song keeps going / silence until the shared start
      this.pendingLoad = false;
      this.loadedId = item.ref;
      this.player.loadVideoById({ videoId: item.ref, startSeconds: Math.max(0, expectedMs + this.lead) / 1000 });
      this.phase = 'starting';
      this.commandAt = Date.now();
      this.setRate(1);
      return;
    }
    if (!this.player?.getPlayerState) return;
    const YT = window.YT;
    const state = this.player.getPlayerState();
    const now = Date.now();

    // --- paused, or waiting for the shared start moment
    if (!playing || expectedMs < -this.lead) {
      if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) this.player.pauseVideo();
      this.phase = 'idle';
      this.setRate(1);
      this.setBlocked(false);
      const target = Math.max(0, expectedMs);
      if (state === YT.PlayerState.CUED || state === YT.PlayerState.UNSTARTED) {
        // seekTo() would start a cued video, so re-cue at the right spot instead
        if (Math.abs(this.cuedAt - target) > 1000) this.cue(item.ref, target);
      } else if (state === YT.PlayerState.PAUSED) {
        const pos = this.player.getCurrentTime() * 1000;
        if (Math.abs(pos - target) > 500) this.player.seekTo(target / 1000, true);
      }
      return;
    }

    if (state === YT.PlayerState.ENDED) return;

    // --- should be playing
    if (this.phase === 'starting') {
      // A start is in flight: don't stack more commands on top of it (that is what causes stutter).
      if (state === YT.PlayerState.PLAYING) {
        this.onState(YT.PlayerState.PLAYING);
      } else if (now - this.commandAt > BLOCKED_AFTER_MS) {
        if (state !== YT.PlayerState.BUFFERING) this.setBlocked(true);
        // try once more, gently, in case the first play() was dropped
        if (now - this.commandAt > BLOCKED_AFTER_MS * 2) this.start(expectedMs, state);
      }
      return;
    }
    if (state !== YT.PlayerState.PLAYING) {
      if (state === YT.PlayerState.BUFFERING && this.phase === 'playing') return; // let it buffer
      this.start(expectedMs, state);
      return;
    }

    // --- playing: measure drift, correct gently
    this.phase = 'playing';
    const pos = this.player.getCurrentTime() * 1000;
    if (now < this.settleUntil) {
      // One early look: a start that landed far off (e.g. after waiting for a tap) is fixed right away.
      if (!this.quickChecked && now - (this.playingSince || 0) > 600) {
        this.quickChecked = true;
        if (Math.abs(pos - expectedMs) > SEEK_MS) {
          this.player.seekTo(Math.max(0, expectedMs + this.lead) / 1000, true);
          this.phase = 'starting';
          this.commandAt = now;
          this.samples = [];
        }
      }
      return;
    }
    // while a speed nudge runs, the shared timeline moves at 1x and the video at `rate`
    this.samples.push(pos - expectedMs);
    if (this.samples.length > SAMPLES) this.samples.shift();
    if (this.samples.length < SAMPLES) return;
    const drift = median(this.samples); // > 0: ahead, < 0: behind

    if (this.measureLead) {
      // Learn this phone's start delay from how far off the first start landed.
      this.measureLead = false;
      this.lead = Math.min(MAX_LEAD_MS, Math.max(0, this.lead - drift));
      localStorage.setItem('jam.yt.lead', String(Math.round(this.lead)));
    }

    if (this.rate !== 1) {
      // finish the nudge once caught up (or after its planned time)
      if (Math.abs(drift) < IGNORE_MS / 2 || now > this.rateUntil || Math.sign(drift) === Math.sign(this.rate - 1)) {
        this.setRate(1);
        this.samples = [];
      }
      return;
    }
    const abs = Math.abs(drift);
    if (abs < IGNORE_MS) return;
    const { up, down } = this.nudgeRates();
    const rate = drift < 0 ? up : down;
    if (abs < SEEK_MS && rate) {
      const ms = abs / Math.abs(rate - 1); // time needed at that speed to close the gap
      if (ms <= 15000) {
        this.setRate(rate);
        this.rateUntil = now + ms + 500;
        this.samples = [];
        return;
      }
    }
    if (abs < SEEK_MS && abs < 400) return; // no usable speed: small drift is better left alone than fixed by a stutter
    // Large drift: one seek, aimed with the learned delay.
    this.corrections++;
    this.player.seekTo(Math.max(0, expectedMs + this.lead) / 1000, true);
    this.phase = 'starting';
    this.commandAt = now;
    this.measureLead = true;
    this.samples = [];
  }

  position() {
    return this.player?.getCurrentTime ? this.player.getCurrentTime() * 1000 : null;
  }

  stop() {
    if (this.player?.pauseVideo) this.player.pauseVideo();
    if (this.player) this.setRate(1);
    this.item = null;
    this.mount.hidden = true;
    this.setBlocked(false);
  }
}
