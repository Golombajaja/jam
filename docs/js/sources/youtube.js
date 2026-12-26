// YouTube: plays inside the app through the official IFrame Player API.
//
// Smoothness rules (every seek makes a phone rebuffer, which is what "lag" is):
//  - Never send a second play/seek while the first one is still taking effect.
//  - Judge drift from the median of several samples, not one noisy reading.
//  - The playback speed is never changed. Songs are started precisely, and everything
//    someone does (play, pause, seek, skip) is applied on every phone right away.
//    When a new song starts, every phone is lined up exactly once, in its first seconds.
//    Otherwise a song plays untouched, unless phones end up 30 s or more apart.
//  - Each phone learns how long it takes to start after play/seek, and sends the
//    command that much early, so it lands on time instead of needing another fix.
//
// One player instance is kept for the whole session: on iPhone, once a person
// has tapped the video, later songs can start without another tap.

const START_FIX_MS = 200;     // when a new song starts (or after a tap), a phone this far off is lined up once
// During a song, phones are only pulled back together when they are this far apart.
// Anything less is left alone, so playback is never interrupted.
const STEADY_SEEK_MS = 30000;
const BLOCKED_AFTER_MS = 3500; // play() had no effect: the phone wants a tap
const SAMPLES = 5;
const MAX_LEAD_MS = 2500;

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
    this.samples = [];
    this.cuedAt = 0;
    this.measureLead = false;
    this.corrections = 0;
    this.wasBlocked = false;
    this.songStart = true; // the next measurement is this song's start check
    this.pendingLoad = false;
  }

  canPlay() {
    return { ok: true };
  }

  async ensurePlayer(videoId) {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const YT = await loadApi();
      // Our own iframe, so it is created with allow="autoplay": Chrome-based browsers on
      // Android (Brave, Chrome) then let the video play with sound after any tap on Jam,
      // instead of requiring a tap on the video itself.
      const frame = document.createElement('iframe');
      const params = new URLSearchParams({
        enablejsapi: '1', playsinline: '1', controls: '0', disablekb: '1', rel: '0', fs: '0',
        iv_load_policy: '3', modestbranding: '1', origin: location.origin,
      });
      frame.src = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params}`;
      frame.allow = 'autoplay; encrypted-media; picture-in-picture';
      frame.title = 'YouTube video player';
      frame.setAttribute('frameborder', '0');
      this.mount.replaceChildren(frame);
      await new Promise((resolve) => {
        this.player = new YT.Player(frame, {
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
        this.samples = [];
        this.measureLead = true;
      }
    }
    if (state === YT.PlayerState.ENDED && this.item) {
      // Only if the video that ended is this song's (not the previous one ending late).
      const vid = this.player?.getVideoData?.()?.video_id;
      if (!vid || vid === this.item.ref) this.cb.onEnded(this.item.id);
    }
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
    if (b) this.wasBlocked = true;
    if (this.blocked === b) return;
    this.blocked = b;
    this.cb.onStatus(b ? { kind: 'tap-video', text: 'Your browser is waiting for a tap before it plays sound.', action: 'start-sound' } : null);
  }

  // Called straight from a tap anywhere in Jam. A play() sent during a tap is allowed to
  // start sound, so this unlocks playback without touching the video.
  kick() {
    if (!this.player?.playVideo || !this.item || !this.wantPlaying) return;
    const YT = window.YT;
    const st = this.player.getPlayerState();
    if (st === YT.PlayerState.PLAYING) return;
    if (this.phase === 'starting' && Date.now() - this.commandAt < 1000 && !this.blocked) return;
    if (this.lastExpected != null) this.player.seekTo(Math.max(0, this.lastExpected + this.lead) / 1000, true);
    this.player.playVideo();
    this.phase = 'starting';
    this.commandAt = Date.now();
  }

  isAudible() {
    const YT = window.YT;
    const st = this.player?.getPlayerState?.();
    return st === YT?.PlayerState.PLAYING || st === YT?.PlayerState.BUFFERING;
  }

  endedState() {
    return this.player?.getPlayerState?.() === window.YT?.PlayerState.ENDED;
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
  }

  // Called about twice a second and whenever the shared state changes.
  async sync(item, expectedMs, playing, rev) {
    if (!this.item && Date.now() < (this.retryAt || 0)) return; // YouTube just failed to load
    this.mount.hidden = false;
    this.wantPlaying = playing && expectedMs >= -this.lead;
    this.lastExpected = expectedMs;
    if (!this.item || this.item.id !== item.id || this.item.ref !== item.ref) {
      const wasPlaying = !!this.item && this.isAudible();
      this.item = item;
      this.resetItem();
      this.lastRev = rev;
      try {
        await this.ensurePlayer(item.ref);
      } catch (e) {
        // No internet, or an ad blocker stopped YouTube: say so, and try again every few seconds.
        this.ready = null;
        if (this.item === item) this.item = null;
        this.retryAt = Date.now() + 5000;
        this.loadFailed = true;
        this.cb.onStatus({ kind: 'yt-load', text: 'YouTube can’t load on this phone. Check your internet, and turn off any ad blocker for this page. Jam keeps trying.' });
        throw e;
      }
      if (this.loadFailed) { this.loadFailed = false; this.cb.onStatus(null); }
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
        return;
    }
    if (!this.player?.getPlayerState) return;
    const YT = window.YT;
    const state = this.player.getPlayerState();
    const now = Date.now();

    // --- paused, or waiting for the shared start moment
    if (!playing || expectedMs < -this.lead) {
      this.lastRev = rev;
      if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) this.player.pauseVideo();
      this.phase = 'idle';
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
      this.lastRev = rev;
      this.start(expectedMs, state);
      return;
    }

    // --- playing
    this.phase = 'playing';
    if (rev !== this.lastRev) {
      // Someone seeked (or resumed): apply it here too.
      this.lastRev = rev;
      this.seek(expectedMs, now);
      return;
    }
    const pos = this.player.getCurrentTime() * 1000;
    if (now - (this.playingSince || 0) < 400) return; // first moments after a start are noisy
    this.samples.push(pos - expectedMs);
    if (this.samples.length > SAMPLES) this.samples.shift();

    if (this.measureLead) {
      // Right after a start: how far off did it land? Learn this phone's start delay from it.
      // A start that had to wait for a tap began from a stale spot: line that one up once.
      if (this.samples.length < 3) return;
      const d0 = median(this.samples);
      this.measureLead = false;
      const afterTap = this.wasBlocked;
      this.wasBlocked = false;
      // Only a normal start says something about this phone's start delay. A start after a
      // tap began from a stale spot, and a huge miss means something else went wrong.
      if (!afterTap && Math.abs(d0) < 1500) {
        const learned = localStorage.getItem('jam.yt.lead') !== null;
        this.lead = Math.min(MAX_LEAD_MS, Math.max(0, this.lead - d0 * (learned ? 0.5 : 1)));
        localStorage.setItem('jam.yt.lead', String(Math.round(this.lead)));
      }
      const songStart = this.songStart;
      this.songStart = false;
      if ((afterTap || songStart) && Math.abs(d0) > START_FIX_MS) {
        this.seek(expectedMs, now);
      }
      this.samples = [];
      return;
    }

    // Steady playback is never touched unless something went badly wrong (e.g. the
    // network stalled the video): only then one seek brings it back.
    if (this.samples.length < SAMPLES) return;
    const drift = median(this.samples);
    if (Math.abs(drift) > STEADY_SEEK_MS) this.seek(expectedMs, now);
  }

  seek(expectedMs, now) {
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
    this.item = null;
    this.mount.hidden = true;
    this.retryAt = 0;
    if (this.loadFailed) { this.loadFailed = false; this.cb.onStatus(null); }
    this.setBlocked(false);
  }
}
