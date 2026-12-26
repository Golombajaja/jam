// YouTube: plays inside the app through the official IFrame Player API.
//
// Smoothness rules (every seek makes a phone rebuffer, which is what "lag" is):
//  - Never send a second play/seek while the first one is still taking effect.
//  - Judge drift from the median of several samples, not one noisy reading.
//  - The playback speed is never changed. Songs are started precisely, and everything
//    someone does (play, pause, seek, skip) is applied on every phone right away.
//    When a new song starts, every phone is lined up once, in its first seconds (a second
//    time only if that line-up itself landed clearly off, mostly on a slow phone's first song).
//    Otherwise a song plays untouched, unless phones end up 30 s or more apart.
//  - Each phone learns how long it takes to start after play/seek, and sends the
//    command that much early, so it lands on time instead of needing another fix.
//    What it learns is the delay alone: time lost before the command went out (a late
//    timer, a player still loading) must not count, or the next start overshoots by it.
//
// One player instance is kept for the whole session: on iPhone, once a person
// has tapped the video, later songs can start without another tap.

const START_FIX_MS = 200;     // when a new song starts (or after a tap), a phone this far off is lined up once
const RECHECK_MS = 250;       // that line-up itself landed this far off (rare): one more try, then never again
// During a song, phones are only pulled back together when they are this far apart.
// Anything less is left alone, so playback is never interrupted.
const STEADY_SEEK_MS = 30000;
const BLOCKED_AFTER_MS = 3500; // play() had no effect: the phone wants a tap
const SAMPLES = 5;
const MAX_LEAD_MS = 2500;
const DEFAULT_LEAD_MS = 400;
const LEAD_KEY = 'jam.yt.delay';
const LATE_START_MS = 100;    // a start this late skips ahead instead of beginning at 0:00
const SETTLE_MS = 400;        // the first moments after a start are noisy
const MEASURE_MS = 900;       // how long a start is measured, reading the position often
const MEASURE_EVERY_MS = 60;
const MEASURE_WINDOW_MS = 300;
const LAST_MOMENT_MS = 150;   // the next song is loaded at the latest when this much of the current one is left (see lastMoment)
const SAME_TIMELINE_MS = 250;
const ERROR_CHECK_MS = 1500;
const LOAD_TIMEOUT_MS = 20000; // the player never reported back: start over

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

// How far a phone is from the shared position, from readings { at, d }. The player's clock
// may only move on every quarter of a second, so a single reading can be too low but never too
// high: the highest one in each short window is the true value. The median of the windows then
// ignores a window with a hiccup in it.
function measuredOffset(samples) {
  const windows = new Map();
  for (const { at, d } of samples) {
    const w = Math.floor((at - samples[0].at) / MEASURE_WINDOW_MS);
    windows.set(w, Math.max(d, windows.get(w) ?? -Infinity));
  }
  return median([...windows.values()]);
}

function savedLead() {
  localStorage.removeItem('jam.yt.lead'); // older versions stored a value that was often too high
  const v = parseFloat(localStorage.getItem(LEAD_KEY));
  return v >= 0 && v <= MAX_LEAD_MS ? v : null;
}

export class YouTubeSource {
  constructor({ mount, onEnded, onMeta, onUnplayable, onStatus, onReady }) {
    this.mount = mount;
    this.cb = { onEnded, onMeta, onUnplayable, onStatus, onReady: onReady || (() => {}) };
    this.player = null;
    this.ready = false;   // the player exists and accepts commands
    this.loading = null;
    this.attempt = 0;
    this.destroyed = false;
    this.item = null;
    this.blocked = false;
    this.metaSent = new Set();
    const lead = savedLead();
    this.lead = lead ?? DEFAULT_LEAD_MS; // learned start delay of this phone
    this.learned = lead === null ? 0 : 1; // how many starts it was learned from
    this.rolling = false; // sound has been going on without anyone pausing or stopping it
    this.loadNow = false; // the engine asks for the next song right away
    this.slack = 0;       // how late this page's timers may be (see Engine.beat)
    this.resetItem();
  }

  resetItem() {
    this.phase = 'idle';      // idle | starting | playing
    this.commandAt = 0;       // when the last play/seek was sent
    this.samples = [];
    this.cuedAt = 0;
    this.measureLead = false;
    this.missed = 0;          // how far from the ideal spot the last start was aimed
    this.stalled = false;     // the video ran dry while its start was being measured
    this.endedRev = null;
    this.retried = false;
    this.corrections = 0;
    this.wasBlocked = false;
    this.origin = undefined;
    this.recheck = false;
    this.songStart = true; // the next measurement is this song's start check
    this.pendingLoad = false;
    this.early = false;       // it was started before its time, to avoid silence
  }

  canPlay() {
    return { ok: true };
  }

  // Creates the player once. Until it is ready there is nothing to control; then the engine
  // is told, so the song starts from where the Jam is at that moment, not where it was before.
  load(videoId) {
    if (this.loading) return;
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('YouTube did not respond.')), LOAD_TIMEOUT_MS); });
    this.loading = Promise.race([this.createPlayer(videoId), timeout]).then(() => {
      if (this.destroyed) return;
      this.ready = true;
      if (this.loadFailed) { this.loadFailed = false; this.cb.onStatus(null); }
      this.loading = null;
      this.cb.onReady();
    }, (e) => {
      console.warn(e);
      this.loading = null;
      this.player = null;
      this.attempt++; // whatever that try still brings no longer counts
      if (this.destroyed) return;
      // YouTube's own loader gave up half-way: forget it, so that the next try starts afresh.
      if (!window.YT?.Player) { window.YT = undefined; apiPromise = null; }
      if (this.mount.hidden) return; // the Jam is on something else by now
      // No internet, or an ad blocker stopped YouTube: say so, and try again every few seconds.
      this.retryAt = Date.now() + 5000;
      this.loadFailed = true;
      this.cb.onStatus({ kind: 'yt-load', text: 'YouTube can’t load on this phone. Check your internet, and turn off any ad blocker for this page. Jam keeps trying.' });
    }).finally(() => clearTimeout(timer));
  }

  async createPlayer(videoId) {
    const attempt = ++this.attempt;
    const YT = await loadApi();
    if (this.destroyed || attempt !== this.attempt) return;
    // Our own iframe, so it is created with allow="autoplay": Chrome-based browsers on
    // Android (Brave, Chrome) then let the video play with sound after any tap on Jam,
    // instead of requiring a tap on the video itself.
    const frame = document.createElement('iframe');
    const params = new URLSearchParams({
      enablejsapi: '1', playsinline: '1', controls: '0', disablekb: '1', rel: '0', fs: '0',
      iv_load_policy: '3', modestbranding: '1', origin: location.origin,
    });
    // YouTube refuses to play (error 153) if the browser doesn't tell it which site it is on.
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.src = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params}`;
    frame.allow = 'autoplay; encrypted-media; picture-in-picture';
    frame.title = 'YouTube video player';
    frame.setAttribute('frameborder', '0');
    this.mount.replaceChildren(frame);
    await new Promise((resolve) => {
      const player = new YT.Player(frame, {
        events: {
          onReady: () => resolve(),
          onStateChange: (e) => { if (this.player === player) this.onState(e.data); },
          onError: (e) => { if (this.player === player) this.onError(e.data); },
        },
      });
      this.player = player;
    });
    if (attempt !== this.attempt) return;
    this.loadedId = videoId;
    this.cuedAt = 0;
  }

  onState(state) {
    const YT = window.YT;
    if (state === YT.PlayerState.PLAYING) {
      this.setBlocked(false);
      this.rolling = true;
      this.sendMeta();
      if (this.phase === 'starting') {
        this.phase = 'playing';
        this.playingSince = Date.now();
        this.samples = [];
        this.measureLead = true;
        this.stalled = false;
      } else if (this.stalled) {
        this.playingSince = Date.now(); // measure again from here
        this.samples = [];
      }
    }
    if (state === YT.PlayerState.BUFFERING && this.phase === 'playing' && this.measureLead) this.stalled = true;
    if (state === YT.PlayerState.ENDED) this.endedRev = this.lastRev;
    if (state === YT.PlayerState.ENDED && this.item) {
      // Only if the video that ended is this song's (not the previous one ending late).
      const vid = this.player?.getVideoData?.()?.video_id;
      if (this.pendingLoad) this.cb.onReady(); // the next song is waiting for its moment: don't leave silence
      else if (!vid || vid === this.item.ref) this.cb.onEnded(this.item.id);
    }
  }

  onError(code) {
    if (!this.item) return;
    // An error can still come from the previous video. YouTube doesn't say which video it means,
    // and still names the previous one when the new one is refused. So wait a moment: a video
    // that works has been cued or started by then, a refused one stays "unstarted".
    const vid = this.player?.getVideoData?.()?.video_id;
    if (vid && vid !== this.item.ref) {
      const { item } = this;
      if (this.loadedId !== item.ref) return; // the new one hasn't even been asked for
      setTimeout(() => {
        if (this.item !== item || this.loadedId !== item.ref || !this.ready) return;
        if (this.player.getPlayerState() === window.YT.PlayerState.UNSTARTED) this.fail(code);
      }, ERROR_CHECK_MS);
      return;
    }
    this.fail(code);
  }

  fail(code) {
    if (![2, 100, 101, 150].includes(code)) {
      // A problem of this phone's player, not of the video: others may well hear the song.
      if (!this.retried) { this.retried = true; this.pendingLoad = true; return; }
      this.failedHere = true;
      this.cb.onStatus({ kind: 'yt-error', text: 'YouTube can’t play this song on this phone. The next song may work again.' });
      return;
    }
    const reason = code === 101 || code === 150
      ? "The owner doesn't allow this video outside YouTube."
      : 'This video is unavailable.';
    this.cb.onUnplayable(this.item.id, reason);
  }

  sendMeta() {
    if (!this.item || this.metaSent.has(this.item.id)) return;
    const data = this.player.getVideoData?.() || {};
    if (data.video_id && data.video_id !== this.item.ref) return; // still the previous song's video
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
    if (b) { this.wasBlocked = true; this.rolling = false; }
    if (this.blocked === b) return;
    this.blocked = b;
    this.cb.onStatus(b ? { kind: 'tap-video', text: 'Your browser is waiting for a tap before it plays sound.', action: 'start-sound' } : null);
  }

  // Called straight from a tap anywhere in Jam. A play() sent during a tap is allowed to
  // start sound, so this unlocks playback without touching the video.
  kick() {
    if (!this.ready || !this.item || !this.wantPlaying || this.pendingLoad || this.failedHere) return;
    const YT = window.YT;
    const st = this.player.getPlayerState();
    if (st === YT.PlayerState.PLAYING || st === YT.PlayerState.ENDED) return;
    if (!this.blocked) {
      if (st === YT.PlayerState.BUFFERING) return; // already on its way
      if (this.phase === 'starting' && Date.now() - this.commandAt < 1000) return;
    }
    const expected = this.lastExpected + (Date.now() - this.lastExpectedAt);
    this.player.seekTo(Math.max(0, expected + this.lead) / 1000, true);
    this.player.playVideo();
    this.phase = 'starting';
    this.missed = 0;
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
    this.rolling = false;
    this.loadedId = videoId;
    this.cuedAt = ms;
    this.player.cueVideoById({ videoId, startSeconds: ms / 1000 });
  }

  // Sends play (from a cued/paused state) aimed at landing on `expectedMs` after this phone's start delay.
  start(expectedMs, state) {
    const YT = window.YT;
    const target = Math.max(0, expectedMs + this.lead);
    const cuedRightThere = (state === YT.PlayerState.CUED || state === YT.PlayerState.UNSTARTED)
      && this.cuedAt === 0 && target <= LATE_START_MS;
    if (!cuedRightThere) this.player.seekTo(target / 1000, true);
    this.missed = (cuedRightThere ? 0 : target) - (expectedMs + this.lead);
    this.player.playVideo();
    this.phase = 'starting';
    this.commandAt = Date.now();
  }

  // Called about twice a second and whenever the shared state changes.
  sync(item, expectedMs, playing, rev) {
    this.mount.hidden = false;
    this.wantPlaying = playing && expectedMs >= -this.lead;
    this.lastExpected = expectedMs;
    this.lastExpectedAt = Date.now();
    if (!this.ready) {
      if (Date.now() >= (this.retryAt || 0)) this.load(item.ref);
      return;
    }
    // A repeat of a looping song (a new round) starts like any new song.
    if (!this.item || this.item.id !== item.id || this.item.ref !== item.ref || this.item.round !== item.round) {
      const wasPlaying = !!this.item && (this.isAudible() || this.rolling);
      this.item = item;
      this.resetItem();
      this.lastRev = rev;
      if (this.failedHere) { this.failedHere = false; this.cb.onStatus(null); }
      // Moving on from a song while the Jam plays (often with the screen locked): don't cue,
      // which stops the player. Load the next video at its start moment instead, which
      // plays it straight away without needing a tap.
      this.pendingLoad = playing && (wasPlaying || document.hidden || this.endedState());
      if (!this.pendingLoad && (this.loadedId !== item.ref || Math.abs(this.cuedAt - Math.max(0, expectedMs)) > 300)) {
        this.cue(item.ref, Math.max(0, expectedMs));
      }
    }
    if (this.failedHere) return;
    if (this.pendingLoad) {
      if (!playing) { this.pendingLoad = false; this.cue(item.ref, Math.max(0, expectedMs)); return; }
      // The previous song keeps going until the shared start. But if it has run out, or is about
      // to, the next one starts now and is lined up later: a locked phone must not go silent.
      const wait = Math.min(-this.lead - expectedMs, this.rolling ? this.soundLeft() - this.lastMoment() : Infinity);
      if (wait > this.slack && !this.loadNow) return;
      this.early = expectedMs < -this.lead - 1;
      this.pendingLoad = false;
      this.loadedId = item.ref;
      this.player.loadVideoById({ videoId: item.ref, startSeconds: Math.max(0, expectedMs + this.lead) / 1000 });
      this.phase = 'starting';
      this.missed = Math.max(0, -(expectedMs + this.lead));
      this.commandAt = Date.now();
      this.rolling = true;
      this.loadNow = false;
      return;
    }
    this.loadNow = false;
    const YT = window.YT;
    const state = this.player.getPlayerState();
    const now = Date.now();

    // --- paused, or waiting for the shared start moment
    if (!playing || (expectedMs < -this.lead && !this.early)) {
      this.lastRev = rev;
      this.origin = undefined;
      this.early = false;
      this.rolling = false;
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

    if (state === YT.PlayerState.ENDED) {
      // Someone went back in the song after it had ended here: play it again from there.
      if (rev !== this.endedRev && expectedMs < this.player.getDuration() * 1000 - 2000) {
        this.lastRev = rev;
        this.endedRev = rev;
        this.start(expectedMs, state);
      }
      return;
    }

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
    const origin = now - expectedMs; // when the song began, on the shared timeline
    if (rev !== this.lastRev) {
      this.lastRev = rev;
      // Someone seeked (or resumed): apply it here too. But if the song just goes on as it was
      // (this phone was offline, and hears that the others are where it is), leave it alone.
      if (this.origin === undefined || Math.abs(origin - this.origin) > SAME_TIMELINE_MS) {
        this.origin = origin;
        this.seek(expectedMs, now);
        return;
      }
    }
    this.origin = origin;
    if (this.early && expectedMs < 0) return; // line it up once the shared start has come
    const pos = this.player.getCurrentTime() * 1000;
    if (now - (this.playingSince || 0) < SETTLE_MS) return;
    this.samples.push({ at: now, d: pos - expectedMs });

    if (this.measureLead) {
      // Right after a start: how far off did it land? Learn this phone's start delay from it.
      // A start that had to wait for a tap began from a stale spot: line that one up once.
      if (this.samples.length < 3 || now - this.samples[0].at < MEASURE_MS) return;
      const d0 = measuredOffset(this.samples);
      this.measureLead = false;
      this.early = false;
      const afterTap = this.wasBlocked;
      this.wasBlocked = false;
      // Only a normal start says something about this phone's start delay. A start after a
      // tap began from a stale spot, a stall is the network's, and a huge miss means
      // something else went wrong.
      const wrongBy = d0 - this.missed;
      if (!afterTap && !this.stalled && Math.abs(wrongBy) < 1500) {
        // the first start counts fully, later ones are averaged, since every start varies a bit
        this.lead = Math.min(MAX_LEAD_MS, Math.max(0, this.lead - wrongBy / Math.min(4, this.learned + 1)));
        this.learned++;
        localStorage.setItem(LEAD_KEY, String(Math.round(this.lead)));
      }
      this.stalled = false;
      const songStart = this.songStart;
      this.songStart = false;
      this.samples = [];
      if (afterTap || songStart) {
        this.recheck = Math.abs(d0) > START_FIX_MS;
        if (this.recheck) this.seek(expectedMs, now);
      } else if (this.recheck) {
        this.recheck = false;
        if (Math.abs(d0) > RECHECK_MS) this.seek(expectedMs, now);
      }
      return;
    }
    if (this.samples.length > SAMPLES) this.samples.shift();

    // Steady playback is never touched unless something went badly wrong (e.g. the
    // network stalled the video): only then one seek brings it back.
    if (this.samples.length < SAMPLES) return;
    const drift = median(this.samples.map((x) => x.d));
    if (Math.abs(drift) > STEADY_SEEK_MS) this.seek(expectedMs, now);
  }

  seek(expectedMs, now) {
    this.corrections++;
    this.player.seekTo(Math.max(0, expectedMs + this.lead) / 1000, true);
    this.phase = 'starting';
    this.missed = 0;
    this.commandAt = now;
    this.measureLead = true;
    this.samples = [];
  }

  // On a phone that starts quickly, this has to be less than its start delay. Otherwise every song
  // would begin a little earlier than the one before, and this phone would run ahead of the others.
  lastMoment() {
    return Math.min(LAST_MOMENT_MS, this.lead / 2);
  }

  // How long this phone still has sound from the video that is in the player now.
  soundLeft() {
    if (!this.ready || this.player.getPlayerState() === window.YT.PlayerState.ENDED) return 0;
    if (!this.isAudible()) return 0;
    const left = this.player.getDuration() * 1000 - this.player.getCurrentTime() * 1000;
    return left > 0 ? left : 0;
  }

  // The real length of this song, once its own video plays.
  lengthMs(itemId) {
    if (!this.ready || this.item?.id !== itemId || this.pendingLoad || this.phase !== 'playing') return 0;
    const vid = this.player.getVideoData?.()?.video_id;
    return !vid || vid === this.item.ref ? (this.player.getDuration?.() || 0) * 1000 : 0;
  }

  // How long until the next song has to be loaded, `endMs` before the shared end of this one.
  handOverIn(endMs) {
    return Math.max(0, Math.min(endMs - this.lead, this.soundLeft() - this.lastMoment()));
  }

  // How soon the engine should look again, if sooner than its usual twice a second: exactly
  // when the start command is due, and often while a start is being measured.
  wakeIn(expectedMs, playing) {
    if (!this.ready || !this.item || !playing) return null;
    const untilStart = -this.lead - expectedMs;
    if (untilStart > 0) return Math.max(0, Math.min(untilStart, this.pendingLoad && this.rolling ? this.soundLeft() - this.lastMoment() : Infinity)) + 1;
    return this.measureLead && this.phase === 'playing' ? MEASURE_EVERY_MS : null;
  }

  position() {
    return this.player?.getCurrentTime ? this.player.getCurrentTime() * 1000 : null;
  }

  stop() {
    if (this.ready) this.player.pauseVideo();
    this.item = null;
    this.rolling = false;
    this.loadNow = false;
    this.wantPlaying = false;
    if (this.failedHere) { this.failedHere = false; this.cb.onStatus(null); }
    this.mount.hidden = true;
    this.retryAt = 0;
    if (this.loadFailed) { this.loadFailed = false; this.cb.onStatus(null); }
    this.setBlocked(false);
  }

  // The Jam was left: a player that is still loading must not show up in the next one.
  destroy() {
    this.stop();
    this.destroyed = true;
  }
}
