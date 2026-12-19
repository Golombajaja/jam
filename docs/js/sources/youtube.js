// YouTube: plays inside the app through the official IFrame Player API.
// One player instance is kept for the whole session: on iPhone, once a person
// has tapped the video, later songs can start without another tap.

const DRIFT_MS = 400;        // correct when further off than this
const SEEK_COOLDOWN_MS = 2500;
const BLOCKED_AFTER_MS = 2500; // play() had no effect: the phone wants a tap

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

export class YouTubeSource {
  constructor({ mount, onEnded, onMeta, onUnplayable, onStatus }) {
    this.mount = mount;          // element that hosts the video
    this.cb = { onEnded, onMeta, onUnplayable, onStatus };
    this.player = null;
    this.ready = null;
    this.item = null;
    this.lastSeek = 0;
    this.playRequestedAt = 0;
    this.blocked = false;
    this.metaSent = new Set();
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
    })();
    return this.ready;
  }

  onState(state) {
    const YT = window.YT;
    if (state === YT.PlayerState.PLAYING) {
      this.setBlocked(false);
      this.sendMeta();
    }
    if (state === YT.PlayerState.ENDED && this.item) this.cb.onEnded(this.item.id);
  }

  onError(code) {
    if (!this.item) return;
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

  // Called about once a second and whenever the shared state changes.
  async sync(item, expectedMs, playing) {
    this.mount.hidden = false;
    if (!this.item || this.item.id !== item.id) {
      this.item = item;
      this.lastSeek = 0;
      await this.ensurePlayer(item.ref);
      if (this.loadedId !== item.ref) {
        // cue (not load) so nothing plays before the shared start time
        this.cue(item.ref, Math.max(0, expectedMs));
      } else {
        this.cuedAt = 0;
      }
    }
    if (!this.player?.getPlayerState) return;
    const YT = window.YT;
    const state = this.player.getPlayerState();
    const isPlaying = state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING;

    if (!playing || expectedMs < 0) {
      // Paused, or waiting for the shared start moment.
      if (isPlaying) this.player.pauseVideo();
      const target = Math.max(0, expectedMs);
      if (state === YT.PlayerState.CUED || state === YT.PlayerState.UNSTARTED) {
        // seekTo() would start a cued video, so re-cue at the right spot instead.
        if (Math.abs((this.cuedAt || 0) - target) > 1000) this.cue(item.ref, target);
      } else {
        const pos = (this.player.getCurrentTime() || 0) * 1000;
        if (Math.abs(pos - target) > DRIFT_MS && Date.now() - this.lastSeek > 800) {
          this.player.seekTo(target / 1000, true);
          this.lastSeek = Date.now();
        }
      }
      this.playRequestedAt = 0;
      this.setBlocked(false);
      return;
    }

    if (state === YT.PlayerState.ENDED) return;
    if (!isPlaying) {
      if (!this.playRequestedAt) this.playRequestedAt = Date.now();
      this.player.seekTo(expectedMs / 1000, true);
      this.player.playVideo();
      this.lastSeek = Date.now();
      if (Date.now() - this.playRequestedAt > BLOCKED_AFTER_MS) this.setBlocked(true);
      return;
    }
    this.playRequestedAt = 0;
    if (state === YT.PlayerState.BUFFERING) return;
    const pos = this.player.getCurrentTime() * 1000;
    if (Math.abs(pos - expectedMs) > DRIFT_MS && Date.now() - this.lastSeek > SEEK_COOLDOWN_MS) {
      this.player.seekTo(expectedMs / 1000, true);
      this.lastSeek = Date.now();
    }
  }

  cue(videoId, ms) {
    this.loadedId = videoId;
    this.cuedAt = ms;
    this.player.cueVideoById({ videoId, startSeconds: ms / 1000 });
  }

  position() {
    return this.player?.getCurrentTime ? this.player.getCurrentTime() * 1000 : null;
  }

  stop() {
    if (this.player?.pauseVideo) this.player.pauseVideo();
    this.item = null;
    this.mount.hidden = true;
    this.setBlocked(false);
  }
}
