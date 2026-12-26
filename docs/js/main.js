// Jam: listen together, in sync. App start-up, screens and controls.
import qrcode from '../vendor/qrcode.mjs';
import { CONFIG } from './config.js';
import {
  initBackend, backendConfigured, createRoom, roomExists, Room, serverNow, myUid, onConnectionChange, CODE_RE,
} from './backend.js';
import { parseLink, tidalUrl } from './links.js';
import { expectedPosition, loopOf, nextLoop } from './timeline.js';
import { Engine } from './engine.js';
import { Autoplay } from './autoplay.js';
import { findRecommended } from './similar.js';
import {
  lookup, search, searchAvailable, findYouTubeMatch, matchFor, knownTidal, tidalNeedsName, forgetTidal, youtubeSearchesUsedUp, searchesBackAt,
} from './meta.js';
import {
  spotifyConfigured, spotifyLoggedIn, startSpotifyLogin, finishSpotifyLogin, spotifyLogout,
} from './spotifyAuth.js';
import { YouTubeSource } from './sources/youtube.js';
import { SpotifySource, spotifyTrackMeta } from './sources/spotify.js';
import { FakeSource } from './sources/fake.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// Test mode (automated tests only). Kept for the tab's lifetime, like the emulator setting.
if (params.get('test') === '1') sessionStorage.setItem('jam.test', '1');
const TEST = sessionStorage.getItem('jam.test') === '1';
const LS = { name: 'jam.name', room: 'jam.room', share: 'jam.pendingShare' };

let room = null;
let engine = null;
let autoplay = null;
let wakeLock = null;
let seeking = false;
let toastTimer = 0;
let filledMeta = new Set();

// ---------------------------------------------------------------- helpers

function show(view) {
  for (const v of ['loading', 'home', 'name', 'room']) $(`view-${v}`).hidden = v !== view;
}

function toast(text, ms = 2600) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  // As a popover it is drawn above an open sheet, which would otherwise cover it.
  if (t.showPopover) {
    if (t.matches(':popover-open')) t.hidePopover();
    t.showPopover();
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (t.hidePopover && t.matches(':popover-open')) t.hidePopover();
    t.hidden = true;
  }, ms);
}

// For taps that change the shared Jam: a refused change is said, not swallowed.
function act(promise) {
  Promise.resolve(promise).catch((e) => {
    console.warn(e);
    toast('That didn’t work. Check your internet and try again.', 4000);
  });
}

// For things Jam does by itself: the next song or the next try sorts it out.
const quietly = (promise) => Promise.resolve(promise).catch((e) => console.warn(e));

function fmt(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function roomLink(code) {
  return `${location.origin}${location.pathname}?r=${code}`;
}

function setUrlRoom(code) {
  const u = new URL(location.href);
  u.search = '';
  if (code) u.searchParams.set('r', code);
  for (const k of ['test', 'emu']) if (params.get(k)) u.searchParams.set(k, params.get(k));
  history.replaceState(null, '', u);
}

const SOURCE_NAME = { youtube: 'YouTube', spotify: 'Spotify', tidal: 'TIDAL', fake: 'Test' };

function itemTitle(it) {
  if (it.title) return it.title;
  return { youtube: 'YouTube video', spotify: 'Spotify song', tidal: 'TIDAL song', fake: it.ref }[it.source] || 'Song';
}

function openUrl(it) {
  if (it.source === 'youtube') return `https://www.youtube.com/watch?v=${it.ref}`;
  if (it.source === 'spotify') return `https://open.spotify.com/track/${it.ref}`;
  if (it.source === 'tidal') return tidalUrl(it.ref);
  return null;
}

function openDialog(id) {
  const d = $(id);
  if (!d.open) d.showModal();
}

function closeDialog(id) {
  const d = $(id);
  if (d.open) d.close();
}

// ---------------------------------------------------------------- start-up

async function boot() {
  wireStaticUi();

  // Back from Spotify sign-in?
  const spotifyResult = await finishSpotifyLogin().catch(() => 'token-failed');
  if (spotifyResult === true) toast('Spotify connected');
  else if (spotifyResult === 'denied') toast('Spotify was not connected');
  else if (spotifyResult && spotifyResult !== false) toast('Spotify sign-in failed. Please try again.');

  // Shared from another app (Android share sheet)?
  const shared = params.get('url') || params.get('text') || '';
  if (shared) localStorage.setItem(LS.share, shared);

  if (!backendConfigured()) {
    show('home');
    $('setup-warning').hidden = false;
    $('btn-start').disabled = true;
    return;
  }

  let code = (params.get('r') || '').toUpperCase();
  const last = safeJson(localStorage.getItem(LS.room));
  if (!CODE_RE.test(code) && last && (spotifyResult || shared)) code = last.code; // returning from Spotify or a share
  if (CODE_RE.test(code)) {
    const name = localStorage.getItem(LS.name);
    if (name && last && last.code === code) {
      await enterRoom(code, name);
    } else {
      askName(code);
    }
    return;
  }
  show('home');
  if (shared) toast('Start or join a Jam, then your song is added.', 4000);
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// ---------------------------------------------------------------- home & name

const CANT_CONNECT = 'Jam can’t connect right now. Check your internet and try again.';

// Without a connection Firebase can wait forever, which looks like a button that does nothing.
function orGiveUp(promise, ms = 15000) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timed out')), ms); }),
  ]).finally(() => clearTimeout(t));
}

let pendingCode = null; // null = creating a new Jam

function askName(code) {
  pendingCode = code;
  $('name-title').textContent = code ? `Join Jam ${code}` : 'Start a Jam';
  $('btn-name').textContent = code ? 'Join' : 'Start';
  $('name-intro').textContent = code
    ? 'You’ll hear the same music as everyone in this Jam, on this phone. No account needed. Your name is shown to the others.'
    : 'Your friends see this name. No account needed.';
  $('name-input').value = localStorage.getItem(LS.name) || '';
  show('name');
  setTimeout(() => $('name-input').focus(), 50);
}

async function onNameSubmit(e) {
  e.preventDefault();
  const name = $('name-input').value.trim().slice(0, 40);
  if (!name) return;
  localStorage.setItem(LS.name, name);
  $('btn-name').disabled = true;
  const label = $('btn-name').textContent;
  $('btn-name').textContent = 'Connecting…';
  $('btn-name-back').disabled = true;
  try {
    await orGiveUp(initBackend());
    let code = pendingCode;
    if (!code) code = await orGiveUp(createRoom());
    await enterRoom(code, name);
  } catch (err) {
    console.error(err);
    toast(CANT_CONNECT, 5000);
    show(pendingCode ? 'name' : 'home');
  } finally {
    $('btn-name').disabled = false;
    $('btn-name').textContent = label;
    $('btn-name-back').disabled = false;
  }
}

function onJoinSubmit(e) {
  e.preventDefault();
  const code = $('join-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!CODE_RE.test(code)) { toast('A Jam code has 6 letters and numbers.'); return; }
  askName(code);
}

// ---------------------------------------------------------------- room

async function enterRoom(code, name) {
  await orGiveUp(initBackend());
  if (!(await orGiveUp(roomExists(code)))) {
    localStorage.removeItem(LS.room);
    setUrlRoom(null);
    show('home');
    toast(`There is no Jam with the code ${code}. Check the code, or ask for a new link.`, 5000);
    return;
  }
  const joined = new Room(code);
  room = joined;
  await room.join(name, { spotify: spotifyLoggedIn() });
  localStorage.setItem(LS.room, JSON.stringify({ code }));
  setUrlRoom(code);
  $('room-code').textContent = code;
  show('room');

  const sources = {
    youtube: new YouTubeSource({
      mount: $('yt-mount'),
      onEnded: (id) => engine?.ended(id),
      // For a Spotify or TIDAL song playing as its YouTube version, only the length is useful.
      onMeta: (id, m) => quietly(joined.fillMeta(id, joined.itemById(id)?.source === 'youtube' ? m : { durationMs: m.durationMs })),
      onUnplayable: (id, reason) => {
        const it = joined.itemById(id);
        // With Spotify set up, phones with Premium can still play it. Otherwise nobody can.
        if (it?.source === 'spotify' && spotifyConfigured()) { quietly(joined.setMatch(id, 'none')); return; }
        if (it?.source === 'tidal') forgetTidal(it.ref);
        toast(`Skipped: ${reason}`, 4000);
        quietly(joined.markUnplayable(id, reason));
      },
      onReady: () => engine?.tick(),
      onStatus: (s) => engine?.sourceStatus('youtube', s),
    }),
    spotify: new SpotifySource({
      onStatus: (s) => engine?.sourceStatus('spotify', s),
      onMeta: (id, m) => quietly(joined.fillMeta(id, m)),
    }),
  };
  if (TEST) {
    sources.fake = new FakeSource({ onEnded: (id) => engine?.ended(id), onMeta: (id, m) => quietly(joined.fillMeta(id, m)) });
  }
  engine = new Engine(room, sources, {
    onStatus: renderStatus,
    needMatch,
    spotifyConfigured: spotifyConfigured(),
    canMatch: !!CONFIG.youtubeApiKey,
    searchesUsedUp: youtubeSearchesUsedUp,
  });
  autoplay = new Autoplay(room, {
    findSongs: (basis) => (TEST && window.__findSongs ? window.__findSongs(basis) : findRecommended(basis)),
    serverNow,
    myUid,
    onState: renderAfter,
  });
  room.subscribe((data, key) => {
    if (key === 'settings') { renderAfter(); autoplay.check(); return; }
    if (key === 'queue') fillMissingMeta();
    if (key !== 'members') renderQueue(); // also marks which song is playing
    if (key === 'members') renderMembers();
    renderNow();
    engine.tick();
    autoplay.check();
  });
  quietly(room.ensureSettings());
  room.unsubs.push(onConnectionChange((c) => { $('offline').hidden = c; }));
  keepAwake();
  renderSpotifyButton();
  window.__jam = { room, engine, autoplay, serverNow }; // for automated tests

  const pendingShare = localStorage.getItem(LS.share);
  if (pendingShare) {
    localStorage.removeItem(LS.share);
    // The person is in the Jam already, so trouble with this song must not throw them out of it.
    act(addFromText(pendingShare, {}));
  }
}

async function leaveRoom() {
  if (!room) return;
  engine?.destroy();
  engine = null;
  autoplay?.destroy();
  autoplay = null;
  const left = room;
  room = null;
  quietly(left.leave()); // without internet this can take forever, so don't wait for it
  localStorage.removeItem(LS.room);
  setUrlRoom(null);
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;
  $('yt-mount').replaceChildren();
  show('home');
}

// A song that this phone plays as its YouTube version has none yet: a Spotify song on a
// phone without Spotify Premium, or a TIDAL song added with an older version of Jam.
const matching = new Set();
async function needMatch(item) {
  if (matching.has(item.id)) return;
  matching.add(item.id);
  const inRoom = room;
  const m = item.ytMatch !== 'none' ? await matchFor(item) : 'none';
  if (!inRoom || inRoom !== room) return; // left the Jam meanwhile
  if (m === null) { setTimeout(() => matching.delete(item.id), youtubeSearchesUsedUp() ? 300000 : 15000); return; } // retry later
  if (m === 'none' && (item.source === 'tidal' || !spotifyConfigured())) {
    const reason = `No YouTube version of this ${SOURCE_NAME[item.source]} song was found.`;
    toast(`Skipped: ${reason}`, 4000);
    await quietly(inRoom.markUnplayable(item.id, reason));
    return;
  }
  try {
    await inRoom.setMatch(item.id, m);
  } catch {
    setTimeout(() => matching.delete(item.id), 15000); // retry later
  }
}

// Spotify songs added by someone without Spotify have no title yet: fill them in.
async function fillMissingMeta() {
  const inRoom = room;
  if (!inRoom || !spotifyLoggedIn()) return;
  for (const it of inRoom.queue) {
    if (it.source !== 'spotify' || it.durationMs || filledMeta.has(it.id)) continue;
    filledMeta.add(it.id);
    try { await inRoom.fillMeta(it.id, await spotifyTrackMeta(it.ref)); } catch { /* try again next session */ }
  }
}

// ---------------------------------------------------------------- rendering

function currentItem() {
  const pb = room?.data.playback;
  if (!pb || !pb.itemId || pb.ended) return null;
  return room.itemById(pb.itemId);
}

function renderNow() {
  if (!room) return;
  const pb = room.data.playback;
  const it = currentItem();
  const hasQueue = room.queue.length > 0;
  $('btn-play').disabled = !hasQueue;
  $('btn-next').disabled = !it;
  $('btn-prev').disabled = !it;
  const playing = !!(pb && pb.playing && it);
  // SVG elements have no .hidden property: toggle the attribute itself.
  $('ic-play').toggleAttribute('hidden', playing);
  $('ic-pause').toggleAttribute('hidden', !playing);
  $('btn-play').setAttribute('aria-label', playing ? 'Pause' : 'Play');

  if (!it) {
    $('now-title').textContent = pb?.ended ? 'The queue has ended' : 'Nothing playing';
    $('now-sub').textContent = pb?.ended ? (autoplay?.state === 'looking' ? 'Looking for a song that fits…' : 'Add a song to keep the Jam going') : 'Add a song and invite your friends';
    $('art').hidden = true;
    $('art-empty').hidden = false;
    $('seek').disabled = true;
    return;
  }
  $('now-title').textContent = itemTitle(it);
  $('now-sub').textContent = [it.artist, SOURCE_NAME[it.source], it.rec && 'recommended', it.addedByName && `added by ${it.addedByName}`].filter(Boolean).join(' · ');
  const isVideo = it.source === 'youtube' || it.source === 'tidal'; // TIDAL plays as its YouTube version
  $('art').hidden = isVideo || !it.thumb;
  $('art-empty').hidden = isVideo || !!it.thumb;
  if (!isVideo && it.thumb && $('art').getAttribute('src') !== it.thumb) $('art').src = it.thumb;
  $('seek').disabled = !it.durationMs;
}

// The switch for what comes after the queue. It is hidden while the database still has the old
// rules and can't store it; the Jam then ends with its queue, as before.
function renderAfter() {
  const set = room?.data.settings;
  $('after').hidden = !set;
  if (!set) return;
  const state = autoplay?.state || '';
  $('btn-after').setAttribute('aria-checked', String(!!set.autoplay));
  $('btn-keep').hidden = !(set.autoplay && state === 'rest');
  $('after-text').textContent = !set.autoplay ? 'Off: the music stops after the last song' : {
    looking: 'Looking for songs that fit your Jam…',
    searches: `No more songs can be looked up today (everyone using Jam shares the limit). It goes on around ${searchesBackAt()}. Until then, add songs with a YouTube link.`,
    nothing: 'No fitting song found. Add another song, and Jam tries again.',
    offline: 'Songs can’t be looked up right now. Jam keeps trying.',
    rest: 'Is anyone still listening?',
  }[state] || 'On: Jam goes on with songs that fit yours';
  if (room.data.playback?.ended) renderNow();
}

// Runs continuously: progress bar and countdown.
function frame() {
  if (room && !$('view-room').hidden) {
    const pb = room.data.playback;
    const it = currentItem();
    const dur = it?.durationMs || 0;
    const pos = it ? Math.min(expectedPosition(pb, serverNow()), dur || Infinity) : 0;
    if (!seeking) {
      const v = dur ? Math.min(1000, Math.max(0, Math.round((pos / dur) * 1000))) : 0;
      $('seek').value = String(v);
      $('seek').style.setProperty('--p', `${v / 10}%`);
      $('t-pos').textContent = fmt(pos);
    }
    $('t-dur').textContent = dur ? fmt(dur) : '';
    const cd = $('countdown');
    const showCd = it && pb.playing && pos < -400;
    cd.hidden = !showCd;
    if (showCd) cd.textContent = String(Math.ceil(-pos / 1000));
  }
  requestAnimationFrame(frame);
}

let drag = null; // the song being dragged, if any (see startDrag)
let queueStale = false; // a queue update arrived during a drag

function renderQueue() {
  if (drag) { queueStale = true; return; }
  queueStale = false;
  const list = $('queue');
  const q = room.queue;
  const pb = room.data.playback;
  const curIdx = pb?.ended ? q.length : q.findIndex((x) => x.id === pb?.itemId);
  $('queue-empty').hidden = q.length > 0;
  list.replaceChildren(...q.map((it, i) => {
    const li = document.createElement('li');
    li.className = 'qitem';
    if (it.id === pb?.itemId && !pb?.ended) li.classList.add('current');
    else if (curIdx >= 0 && i < curIdx) li.classList.add('past');
    if (it.unplayable) li.classList.add('bad');
    li.dataset.id = it.id;
    li.append(thumbEl(it));
    const text = document.createElement('div');
    text.className = 'qtext';
    const t = document.createElement('div');
    t.className = 'qtitle';
    t.textContent = (it.id === pb?.itemId && !pb?.ended ? '▶ ' : '') + itemTitle(it);
    const s = document.createElement('div');
    s.className = 'qsub';
    s.textContent = it.unplayable ? `Can't play: ${it.unplayable}` : [it.artist, it.addedByName && `added by ${it.addedByName}`].filter(Boolean).join(' · ');
    if (it.rec && !it.unplayable) {
      const r = document.createElement('span');
      r.className = 'rec';
      r.textContent = 'Recommended';
      s.prepend(r, it.artist ? ' · ' : '');
    }
    s.prepend(badgeEl(it.source));
    text.append(t, s);
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'handle';
    handle.setAttribute('aria-label', 'Drag to move');
    handle.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
    handle.addEventListener('pointerdown', (e) => startDrag(e, li, handle));
    handle.addEventListener('click', (e) => e.stopPropagation());
    handle.addEventListener('contextmenu', (e) => e.preventDefault());
    li.append(text);
    if (!it.unplayable) li.append(loopEl(it));
    li.append(handle);
    li.addEventListener('click', () => openItemMenu(it.id));
    return li;
  }));
}

const LOOP_ARROWS = 'M7 8h11v3l4-4-4-4v3H5v6h2zM17 16H6v-3l-4 4 4 4v-3h13v-6h-2z';
const LOOP_INSIDE = {
  once: '<path d="M10.7 10.7l1.7-1.1v5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  forever: '<path d="M12 12c-.9-1.3-1.6-1.8-2.4-1.8a1.8 1.8 0 000 3.6c.8 0 1.5-.5 2.4-1.8s1.6-1.8 2.4-1.8a1.8 1.8 0 010 3.6c-.8 0-1.5-.5-2.4-1.8z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
};
const LOOP_LABEL = { once: 'Loop: once more', forever: 'Loop: forever' };
const LOOP_TOAST = { once: 'Plays one more time', forever: 'Repeats until you turn it off or skip it' };

// The loop button of a song: off → once more (1) → forever (∞) → off, the same for everyone.
function loopEl(it) {
  const loop = loopOf(room.data.playback, it.id);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = loop ? 'loop on' : 'loop';
  b.dataset.loop = loop || 'off';
  b.setAttribute('aria-label', LOOP_LABEL[loop] || 'Loop: off');
  b.innerHTML = `<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="${LOOP_ARROWS}" fill="currentColor"/>${LOOP_INSIDE[loop] || ''}</svg>`;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    const next = nextLoop(loop);
    room.setLoop(it.id, next).then(() => toast(LOOP_TOAST[next] || 'Loop off'), (err) => {
      console.warn(err);
      // The database still has the rules from before there were loops.
      const oldRules = /permission[_ ]denied/i.test(`${err?.code} ${err?.message}`);
      toast(oldRules
        ? 'Looping isn’t switched on yet. Whoever set up Jam still has to publish its new database rules.'
        : 'That didn’t work. Check your internet and try again.', 5000);
    });
  });
  return b;
}

// Drag a song by its handle (≡). The song follows the finger, the others make room, and on
// release the new position is saved to the shared queue, so every phone sees it.
function startDrag(e, li, handle) {
  if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
  e.preventDefault();
  const items = [...$('queue').children];
  const from = items.indexOf(li);
  if (from < 0) return;
  try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  const pageY = (y) => y + window.scrollY;
  const rects = items.map((el) => { const r = el.getBoundingClientRect(); return { top: pageY(r.top), h: r.height }; });
  // how far the other songs slide to make room: the dragged song's height plus its margins
  const cs = getComputedStyle(li);
  const step = rects[from].h + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
  drag = { li, from, to: from, items, rects, step, startY: pageY(e.clientY), clientY: e.clientY, id: li.dataset.id, raf: 0, moved: false };
  li.classList.add('dragging');
  document.body.classList.add('drag-active');

  const layout = () => {
    const dy = pageY(drag.clientY) - drag.startY;
    const center = rects[from].top + rects[from].h / 2 + dy;
    let to = 0;
    rects.forEach((r, i) => { if (i !== from && r.top + r.h / 2 < center) to++; });
    drag.to = to;
    li.style.transform = `translateY(${dy}px)`;
    items.forEach((el, i) => {
      if (i === from) return;
      let shift = 0;
      if (from < to && i > from && i <= to) shift = -step;
      if (from > to && i < from && i >= to) shift = step;
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  // keep scrolling while the finger rests near the top or bottom edge of the screen
  const autoScroll = () => {
    if (!drag) return;
    const edge = 70;
    const y = drag.clientY;
    const v = !drag.moved ? 0 : y < edge ? -Math.ceil((edge - y) / 6) : y > window.innerHeight - edge ? Math.ceil((y - window.innerHeight + edge) / 6) : 0;
    if (v) { window.scrollBy(0, v); layout(); }
    drag.raf = requestAnimationFrame(autoScroll);
  };
  const move = (ev) => { if (ev.pointerId !== e.pointerId) return; ev.preventDefault(); drag.clientY = ev.clientY; if (Math.abs(ev.clientY - e.clientY) > 8) drag.moved = true; layout(); };
  const end = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    cancelAnimationFrame(drag.raf);
    const { id, to } = drag;
    const moved = ev.type === 'pointerup' && to !== from;
    items.forEach((el) => { el.style.transform = ''; });
    li.classList.remove('dragging');
    document.body.classList.remove('drag-active');
    drag = null;
    if (moved) {
      // show the new order right away; the shared queue confirms it a moment later
      const list = $('queue');
      const rest = items.filter((el) => el !== li);
      rest.splice(to, 0, li);
      list.append(...rest);
      // Songs may have come or gone during the drag, so go by the neighbours, not by the number.
      const others = room.queue.filter((q) => q.id !== id);
      const at = (el) => (el ? others.findIndex((q) => q.id === el.dataset.id) : -1);
      const [prev, next] = [at(rest[to - 1]), at(rest[to + 1])];
      const index = to === 0 ? 0 : prev >= 0 ? prev + 1 : next >= 0 ? next : to;
      room.moveTo(id, index).catch((err) => { toast('Could not move the song. Try again.'); console.warn(err); });
      renderQueue();
    } else if (queueStale) renderQueue();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  drag.raf = requestAnimationFrame(autoScroll);
}

function thumbEl(it) {
  if (it.thumb) {
    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = '';
    img.loading = 'lazy';
    img.src = it.thumb;
    return img;
  }
  const d = document.createElement('div');
  d.className = 'thumb';
  d.textContent = '♪';
  return d;
}

function badgeEl(source) {
  const b = document.createElement('span');
  b.className = `badge ${source}`;
  b.textContent = SOURCE_NAME[source] || source;
  return b;
}

function renderMembers() {
  const m = room.data.members || {};
  const entries = Object.entries(m);
  $('member-count').textContent = String(Math.max(1, entries.length));
  $('members').replaceChildren(...entries.map(([uid, v]) => {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.textContent = v.name + (uid === myUid() ? ' (you)' : '');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = v.spotify ? 'Spotify connected' : '';
    li.append(n, tag);
    return li;
  }));
}

function renderStatus(s) {
  const box = $('status');
  if (!s) { box.hidden = true; return; }
  box.hidden = false;
  $('status-text').textContent = s.text;
  const link = $('status-link');
  const btn = $('status-btn');
  link.hidden = true;
  btn.hidden = true;
  link.target = '_blank'; // the spotify: app link below must open in place instead
  if (s.action === 'start-sound') {
    btn.hidden = false;
    btn.textContent = 'Start sound';
    btn.onclick = () => engine?.kick();
  } else if (s.kind === 'spotify-connect' || s.action === 'spotify-connect') {
    btn.hidden = !spotifyConfigured();
    btn.textContent = s.kind === 'fallback' ? 'Use my Spotify Premium' : 'Connect Spotify';
    btn.onclick = () => startSpotifyLogin();
  } else if (s.kind === 'spotify-open') {
    link.hidden = false;
    link.href = 'spotify:';
    link.target = '_self';
    link.textContent = 'Open Spotify';
  }
}

function renderSpotifyButton() {
  const b = $('btn-spotify');
  b.hidden = !spotifyConfigured() || spotifyLoggedIn();
  $('btn-spotify-out').hidden = !spotifyLoggedIn();
}

// ---------------------------------------------------------------- invite

function openInvite() {
  const link = roomLink(room.code);
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
  $('invite-code').textContent = room.code;
  $('btn-share').hidden = !navigator.share;
  openDialog('dlg-invite');
}

async function shareLink() {
  const url = roomLink(room.code);
  try {
    await navigator.share({ title: 'Join my Jam', text: `Join my Jam and listen with me (code ${room.code})`, url });
  } catch { /* cancelled */ }
}

async function copyLink() {
  const url = roomLink(room.code);
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    prompt('Copy this link:', url);
  }
}

// ---------------------------------------------------------------- adding songs

let searchTimer = 0;
let searchSeq = 0;

function openAdd() {
  $('add-input').value = '';
  $('add-error').hidden = true;
  $('results').replaceChildren();
  $('tidal-extra').hidden = true;
  $('tidal-title').value = '';
  const s = searchAvailable();
  $('add-input').placeholder = s.youtube ? 'Song name or link' : s.spotify ? 'Search Spotify, or paste a link' : 'Paste a link';
  $('add-help').hidden = false;
  updateAddButton();
  openDialog('dlg-add');
  $('add-input').focus(); // during the tap, so the iPhone keyboard opens and no later focus steals the typing
}

const isLink = (v) => !!parseLink(v).source || /^https?:|^spotify:/i.test(v);

// Words are searched for, links are added: the button says which one it does.
function updateAddButton() {
  const v = $('add-input').value.trim();
  const s = searchAvailable();
  const canSearch = s.spotify || s.youtube;
  $('btn-add-submit').textContent = canSearch && !isLink(v) && !(TEST && /^fake:/.test(v)) ? 'Search' : 'Add';
}

function showAddError(text) {
  $('add-error').textContent = text;
  $('add-error').hidden = false;
}

function onAddInput() {
  updateAddButton();
  const v = $('add-input').value.trim();
  $('add-error').hidden = true;
  const parsed = parseLink(v);
  // The name finds the YouTube version. TIDAL needs it only without the lookup, Spotify only without Spotify connected.
  const spotifyName = parsed.source === 'spotify' && !spotifyLoggedIn() && !!CONFIG.youtubeApiKey;
  $('tidal-extra').hidden = !(parsed.source === 'tidal' && tidalNeedsName()) && !spotifyName;
  $('tidal-hint').textContent = parsed.source === 'tidal'
    ? 'Type the song and artist. Jam then plays its YouTube version on every phone.'
    : 'Optional: song and artist, if the song name doesn’t show up by itself.';
  $('tidal-title').placeholder = parsed.source === 'tidal' ? 'Song – Artist' : 'Song – Artist (optional)';
  if (parsed.source === 'tidal' && tidalNeedsName() && !$('tidal-title').value) $('tidal-title').value = knownTidal(parsed.ref)?.title || '';
  clearTimeout(searchTimer);
  const s = searchAvailable();
  if (!v || isLink(v) || !(s.spotify || s.youtube)) {
    searchSeq++; // a search still on its way no longer matters
    $('results').replaceChildren();
    return;
  }
  // YouTube searches are few and shared by everyone, so they wait for the Search button.
  if (!s.youtube) searchTimer = setTimeout(() => runSearch(v), 350);
}

async function runSearch(q) {
  const seq = ++searchSeq;
  $('btn-add-submit').disabled = true;
  const { results: res, usedUp, failed } = await search(q);
  $('btn-add-submit').disabled = false;
  if (seq !== searchSeq) return;
  $('add-help').hidden = res.length > 0;
  if (usedUp) showAddError(`Today’s YouTube searches are used up (everyone using Jam shares them). They come back around ${searchesBackAt()}. Until then, paste a YouTube link.`);
  else if (failed) showAddError('The search didn’t work. Check your internet and try again, or paste a link.');
  else if (!res.length) showAddError('Nothing found. Try other words, or paste a link.');
  $('results').replaceChildren(...res.map((r) => {
    const li = document.createElement('li');
    li.className = 'qitem';
    li.append(thumbEl(r));
    const text = document.createElement('div');
    text.className = 'qtext';
    const t = document.createElement('div');
    t.className = 'qtitle';
    t.textContent = r.title;
    const s = document.createElement('div');
    s.className = 'qsub';
    s.textContent = r.artist || '';
    text.append(t, s);
    li.append(text, badgeEl(r.source));
    li.addEventListener('click', async () => {
      if (adding) return;
      adding = true;
      try {
        if (r.source === 'spotify' && CONFIG.youtubeApiKey) {
          const m = await findYouTubeMatch(r);
          if (m !== null) r.ytMatch = m;
        }
        await room.addItem(r);
        toast(`Added “${r.title}”`);
        closeDialog('dlg-add');
      } catch (err) {
        console.error(err);
        showAddError('The song could not be added. Check your internet and try again.');
      } finally {
        adding = false;
      }
    });
    return li;
  }));
}

let adding = false;

async function onAddSubmit(e) {
  e.preventDefault();
  const v = $('add-input').value.trim();
  if (!v) return;
  const parsed = parseLink(v);
  if (parsed.error && !(TEST && /^fake:\d+$/.test(v))) {
    const s = searchAvailable();
    if ((s.spotify || s.youtube) && !/^https?:|^spotify:/i.test(v)) { $('add-error').hidden = true; $('add-input').blur(); runSearch(v); return; }
    showAddError(parsed.error);
    return;
  }
  if (adding) return; // a second tap while the first is still looking the song up
  adding = true;
  const btn = $('btn-add-submit');
  btn.disabled = true;
  btn.textContent = 'Adding…';
  try {
    if (await addFromText(v, { title: $('tidal-title').value.trim() })) closeDialog('dlg-add');
  } catch (err) {
    console.error(err);
    showAddError('The song could not be added. Check your internet and try again.');
  } finally {
    adding = false;
    btn.disabled = false;
    updateAddButton();
  }
}

// The song can't be added yet: explain it in the Add sheet, which is opened with the link
// filled in if the song was shared from another app. With needName, a (better) name helps.
function explainInAddSheet(link, msg, needName) {
  if (!$('dlg-add').open) {
    openAdd();
    $('add-input').value = link;
    onAddInput();
  }
  showAddError(msg);
  if (!needName) return;
  $('tidal-extra').hidden = false;
  $('tidal-title').focus();
}

function lookupFailed(service) {
  return youtubeSearchesUsedUp()
    ? `${service} songs need a YouTube search, and today’s are used up. They come back around ${searchesBackAt()}. Until then, paste a YouTube link.`
    : `Jam couldn’t look up this ${service} song. Check your internet and try again, or paste a YouTube link.`;
}

// Why a TIDAL song can't be added, or '' if it can. Without a YouTube version nobody would hear it.
function tidalProblem(meta) {
  if (!CONFIG.youtubeApiKey) return 'This copy of Jam can’t play TIDAL songs, because YouTube search isn’t set up.';
  if (meta.problem === 'unknown') return 'TIDAL doesn’t know this song. Copy the link again in TIDAL with Share → Copy link.';
  if (meta.problem === 'lookup') return 'Jam can’t reach TIDAL right now. Check your internet and try again in a moment.';
  if (!tidalNeedsName() && meta.ytMatch === 'none') return `“${meta.title}” by ${meta.artist} isn’t on YouTube in exactly this version, so Jam didn’t add it. You can type its name above to pick another version yourself.`;
  if (!meta.title) return 'TIDAL doesn’t share the song’s name. Type the song and artist, then tap Add.';
  if (meta.ytMatch === 'none') return 'No YouTube version was found. Check the song and artist, then tap Add.';
  if (!meta.ytMatch) return lookupFailed('TIDAL');
  return '';
}

async function addFromText(text, extra) {
  let parsed = parseLink(text);
  if (TEST && /^fake:\d+$/.test(text.trim())) parsed = { source: 'fake', ref: text.trim() };
  if (parsed.error) { toast(parsed.error, 4000); return false; }
  const meta = await lookup(parsed, extra);
  if (meta.source === 'spotify' && !meta.title && CONFIG.youtubeApiKey && !spotifyLoggedIn()) {
    // Without a name the YouTube version can't be found: ask for it instead of adding a silent song.
    explainInAddSheet(text, 'Spotify didn’t share this song’s name. Type the song and artist, then tap Add.', true);
    return false;
  }
  const problem = meta.source === 'tidal' ? tidalProblem(meta) : '';
  if (problem) { explainInAddSheet(text, problem, tidalNeedsName()); return false; }
  if (meta.source === 'spotify' && CONFIG.youtubeApiKey && !spotifyConfigured() && (!meta.ytMatch || meta.ytMatch === 'none')) {
    // Nobody here could hear it: say so now instead of adding a silent song.
    const msg = meta.ytMatch === 'none'
      ? 'No YouTube version of this Spotify song was found, so it can’t play in Jam. Try a YouTube link instead.'
      : lookupFailed('Spotify');
    if ($('dlg-add').open) showAddError(msg); else toast(msg, 6000);
    return false;
  }
  await room.addItem(meta);
  toast(`Added ${meta.title ? `“${meta.title}”` : `a ${SOURCE_NAME[meta.source]} song`}`);
  return true;
}

// ---------------------------------------------------------------- item menu

let menuItemId = null;

function openItemMenu(id) {
  const it = room.itemById(id);
  if (!it) return;
  menuItemId = id;
  $('item-title').textContent = itemTitle(it);
  $('item-sub').textContent = [it.artist, SOURCE_NAME[it.source], it.rec && 'recommended', it.addedByName && `added by ${it.addedByName}`].filter(Boolean).join(' · ');
  const url = openUrl(it);
  $('item-open').hidden = !url;
  if (url) { $('item-open').href = url; $('item-open').textContent = `Open in ${SOURCE_NAME[it.source]}`; }
  const isCurrent = room.data.playback?.itemId === id && !room.data.playback?.ended;
  $('item-next').hidden = isCurrent;
  const pos = room.queue.findIndex((q) => q.id === id);
  $('item-up').hidden = pos <= 0;
  $('item-down').hidden = pos < 0 || pos >= room.queue.length - 1;
  $('item-up').parentElement.hidden = $('item-up').hidden && $('item-down').hidden;
  $('item-play').hidden = !!it.unplayable;
  openDialog('dlg-item');
}

// ---------------------------------------------------------------- misc

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* not allowed right now: retried when the page is shown again */ }
}

function wireStaticUi() {
  $('btn-start').addEventListener('click', () => askName(null));
  $('form-join').addEventListener('submit', onJoinSubmit);
  $('form-name').addEventListener('submit', onNameSubmit);
  $('btn-name-back').addEventListener('click', () => { setUrlRoom(null); show('home'); });
  $('btn-leave').addEventListener('click', () => { if (confirm('Leave this Jam?')) leaveRoom(); });
  $('btn-invite').addEventListener('click', openInvite);
  $('btn-share').addEventListener('click', shareLink);
  $('btn-copy').addEventListener('click', copyLink);
  $('btn-members').addEventListener('click', () => openDialog('dlg-members'));
  $('btn-add').addEventListener('click', openAdd);
  $('form-add').addEventListener('submit', onAddSubmit);
  $('add-input').addEventListener('input', onAddInput);
  $('btn-play').addEventListener('click', () => {
    const pb = room.data.playback;
    if (!pb || !pb.itemId || pb.ended) {
      const first = room.queue.find((q) => !q.unplayable);
      if (first) act(room.playItem(first.id));
    } else {
      act(room.togglePlay());
    }
  });
  $('btn-next').addEventListener('click', () => act(room.next()));
  $('btn-prev').addEventListener('click', () => act(room.prev()));
  $('btn-after').addEventListener('click', () => {
    const on = !room.data.settings?.autoplay;
    act(room.setAutoplay(on).then(() => { if (on) autoplay?.wanted(); }));
  });
  $('btn-keep').addEventListener('click', () => act(room.keepRecommending().then(() => autoplay?.wanted())));
  const seek = $('seek');
  let seekItem = null;
  seek.addEventListener('input', () => {
    if (!seeking) seekItem = currentItem()?.id;
    seeking = true;
    const dur = currentItem()?.durationMs || 0;
    $('t-pos').textContent = fmt((seek.value / 1000) * dur);
    seek.style.setProperty('--p', `${seek.value / 10}%`);
  });
  seek.addEventListener('change', () => {
    const it = currentItem();
    // If the next song began during the drag, the chosen spot was meant for the old one.
    if (it?.durationMs && it.id === seekItem) act(room.seekTo((seek.value / 1000) * it.durationMs));
    seeking = false;
  });
  // Dragging back to where it started is no "change", so letting go has to count as well.
  for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
    seek.addEventListener(ev, () => setTimeout(() => { seeking = false; }, 100));
  }
  $('btn-spotify').addEventListener('click', () => startSpotifyLogin());
  $('btn-spotify-out').addEventListener('click', async () => {
    engine?.sources.spotify.stop(); // pauses the Spotify app while Jam still may
    spotifyLogout();
    renderSpotifyButton();
    quietly(room?.setServices({ spotify: false }));
    closeDialog('dlg-members');
    toast('Spotify disconnected');
  });
  $('item-play').addEventListener('click', () => { act(room.playItem(menuItemId)); closeDialog('dlg-item'); });
  $('item-next').addEventListener('click', () => { act(room.moveNext(menuItemId)); closeDialog('dlg-item'); toast('Plays next'); });
  const moveBy = (delta) => {
    const i = room.queue.findIndex((q) => q.id === menuItemId);
    if (i < 0) return;
    room.moveTo(menuItemId, i + delta).catch((err) => { toast('Could not move the song. Try again.'); console.warn(err); });
    closeDialog('dlg-item');
  };
  $('item-up').addEventListener('click', () => moveBy(-1));
  $('item-down').addEventListener('click', () => moveBy(1));
  $('item-remove').addEventListener('click', () => { act(room.removeItem(menuItemId)); closeDialog('dlg-item'); });
  $('help-spotify').textContent = !CONFIG.youtubeApiKey
    ? 'Needs Spotify Premium, connected in Jam.'
    : `Paste a song link and Jam plays its YouTube version, no Spotify account needed.${spotifyConfigured() ? ' Phones with Spotify Premium connected play it in Spotify.' : ''}`;
  $('help-tidal').textContent = tidalNeedsName()
    ? 'Paste a song link and type its name. Jam plays its YouTube version on every phone, no TIDAL account needed.'
    : 'Paste a song link. Jam finds the same version on YouTube and plays it on every phone, no TIDAL account needed.';
  for (const b of document.querySelectorAll('[data-help]')) b.addEventListener('click', () => openDialog('dlg-help'));
  for (const b of document.querySelectorAll('[data-close]')) {
    b.addEventListener('click', () => b.closest('dialog').close());
  }
  // tap on the dark backdrop closes a sheet
  for (const d of document.querySelectorAll('dialog')) {
    d.addEventListener('click', (e) => {
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) d.close();
    });
  }
  // Any tap in Jam counts as permission to play sound, so nobody has to tap the video.
  for (const ev of ['click', 'touchend']) document.addEventListener(ev, () => engine?.kick(), true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && room) {
      keepAwake();
      renderSpotifyButton();
      engine?.tick();
    }
  });
  requestAnimationFrame(frame);
}

if ('serviceWorker' in navigator && !TEST) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot().catch((e) => {
  console.error(e);
  show('home');
  toast('Jam could not start. Check your internet, then close this page and open it again.', 6000);
});
