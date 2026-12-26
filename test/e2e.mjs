// End-to-end tests: several simulated phones in one Jam, against the local
// Firebase emulator, with YouTube and Spotify replaced by mocks (test/mocks.mjs).
import { chromium, devices } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { testConfig, YT_MOCK, SpotifyMock, PNG, installYouTubeData, FIND_SONGS } from './mocks.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:8080/jam/';
const Q = '?test=1&emu=127.0.0.1:9000';
const only = process.argv[2];
// SHARD=1/3 runs every third test, so that three runs side by side cover them all.
const [shard, shards] = (process.env.SHARD || '').split('/').map(Number);
let testNo = 0;
let failures = 0;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--autoplay-policy=no-user-gesture-required'] });

async function phone(name, deviceName, { spotify, ytBlock = false, ytSlow = false, ytKey = '', tidalLookup = '', recommend = false } = {}) {
  const context = await browser.newContext({ ...devices[deviceName], serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/jam/js/config.js', (r) => r.fulfill({ contentType: 'text/javascript', body: testConfig(ytKey, tidalLookup) }));
  const ytData = [];
  await installYouTubeData(context, ytData);
  await context.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_MOCK }));
  await context.route('https://www.youtube.com/embed/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>embed</title>' }));
  await context.route('https://i.ytimg.com/**', (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
  const sp = spotify || new SpotifyMock();
  await sp.install(context);
  // ytBlock 'ios': only a tap on the video itself starts sound. true: like Chrome on Android,
  // a tap anywhere on the page (within a few seconds) also allows it.
  if (ytBlock) await context.addInitScript((mode) => { window.__ytBlockPlay = true; window.__ytIOS = mode === 'ios'; }, ytBlock);
  // a slow Android phone: ~0.9 s to start or seek, and a coarse 250 ms position clock
  if (ytSlow) await context.addInitScript(() => { window.__ytLatency = 900; window.__ytQuantize = 0.25; });
  // Recommendations are switched on only in the tests about them.
  await context.addInitScript(recommend ? FIND_SONGS : "window.__findSongs = async () => ({ songs: [], problem: 'nothing' });");
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.on('dialog', (d) => d.accept());
  page.label = name;
  page.sp = sp;
  sp.ctx = context;
  page.ctx = context;
  page.ytData = ytData;
  return page;
}

async function startJam(page, name) {
  await page.goto(BASE + Q);
  await page.click('#btn-start');
  await page.fill('#name-input', name);
  await page.click('#btn-name');
  await page.waitForSelector('#view-room:not([hidden])');
  return page.textContent('#room-code');
}

async function joinJam(page, code, name) {
  await page.goto(`${BASE}${Q}&r=${code}`);
  await page.waitForSelector('#view-name:not([hidden])');
  assert.equal(await page.textContent('#name-title'), `Join Jam ${code}`);
  await page.fill('#name-input', name);
  await page.click('#btn-name');
  await page.waitForSelector('#view-room:not([hidden])');
}

async function addSong(page, text, extra) {
  await page.click('#btn-add');
  await page.fill('#add-input', text);
  if (extra?.tidalTitle) await page.fill('#tidal-title', extra.tidalTitle);
  await page.click('#form-add button[type=submit]');
  await page.waitForFunction(() => !document.getElementById('dlg-add').open);
}

// state helpers evaluated in the page
const pb = (p) => p.evaluate(() => window.__jam.room.data.playback);
const expected = (p) => p.evaluate(() => {
  const { room, serverNow } = window.__jam;
  const b = room.data.playback;
  if (!b || !b.itemId) return 0;
  return b.playing ? b.positionMs + (serverNow() - b.at) : b.positionMs;
});
const fakePos = (p) => p.evaluate(() => (window.__fake && window.__fake.item ? window.__fake.pos() : null));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, timeout = 8000) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for: ${what} (last: ${last})`);
}

// Positions of several phones sampled at the same moment, expressed as offsets
// from the shared timeline (ms). Each phone's sample is compared with its own clock.
async function offsets(phones, getPos = fakePos) {
  return Promise.all(phones.map(async (p) => {
    const [pos, exp] = await Promise.all([getPos(p), expected(p)]);
    return Math.round(pos - exp);
  }));
}

async function test(name, fn) {
  if (only && !name.toLowerCase().includes(only.toLowerCase())) return;
  if (shards && testNo++ % shards !== shard - 1) return;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`✓ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failures++;
    console.log(`✗ ${name}\n   ${e.stack.split('\n').slice(0, 4).join('\n   ')}`);
  }
}

function noErrors(...pages) {
  for (const p of pages) {
    // Expected API answers (e.g. Spotify 404 "no active device") are logged by Chrome as
    // "Failed to load resource"; the app handles them, so only real script errors count.
    const errs = p.errors.filter((e) => !/favicon|Failed to load resource/.test(e));
    assert.deepEqual(errs, [], `${p.label} had page errors: ${errs.join(" | ")}`);
  }
}

async function closeAll(...pages) {
  for (const p of pages) await p.ctx.close();
}

// ======================================================================= tests

await test('Start, invite by link, join, presence', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(new URL(a.url()).searchParams.get('r'), code, 'URL holds the room code');
  await a.click('#btn-invite');
  assert.ok(await a.isVisible('#qr svg'), 'QR code shown');
  assert.equal(await a.textContent('#invite-code'), code);
  await a.click('#dlg-invite [data-close]');
  await joinJam(b, code, 'Ben');
  await waitFor(async () => (await a.textContent('#member-count')) === '2', 'A sees 2 people');
  await b.click('#btn-members');
  const names = await b.$$eval('#members li', (l) => l.map((x) => x.textContent));
  assert.ok(names.some((n) => n.includes('Ana')) && names.some((n) => n.includes('Ben (you)')), names.join());
  await b.click('#dlg-members [data-close]');
  // B closes the app: A sees 1 person
  await b.ctx.close();
  await waitFor(async () => (await a.textContent('#member-count')) === '1', 'A sees 1 person after B left');
  noErrors(a);
  await closeAll(a);
});

await test('Starting a Jam deletes Jams unused for more than 40 days, and only those', async () => {
  // Seeded with admin rights (the emulator accepts "Bearer owner"), so the rules are bypassed here.
  const admin = (path, value) => fetch(`http://127.0.0.1:9000/${path}.json?ns=demo-jam-default-rtdb`, {
    method: value === null ? 'DELETE' : 'PUT', headers: { Authorization: 'Bearer owner' }, body: value === null ? undefined : JSON.stringify(value),
  });
  const read = async (path) => (await fetch(`http://127.0.0.1:9000/${path}.json?ns=demo-jam-default-rtdb`, { headers: { Authorization: 'Bearer owner' } })).json();
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const seeds = { STALE2: 41, FRESH3: 39 };
  for (const [c, days] of Object.entries(seeds)) {
    await admin(`rooms/${c}`, { meta: { createdAt: now - 60 * DAY, createdBy: 'x' }, queue: { s1: { source: 'youtube', ref: 'abc', order: 1 } } });
    await admin(`activity/${c}`, now - days * DAY);
  }
  const a = await phone('A', 'iPhone 15');
  const code = await startJam(a, 'Ana');
  await waitFor(async () => (await read('rooms/STALE2')) === null, 'the 41-day-old Jam is deleted', 5000);
  assert.equal(await read('activity/STALE2'), null, 'its activity entry is deleted too');
  assert.ok(await read('rooms/FRESH3'), 'the 39-day-old Jam is kept');
  assert.ok(await read(`activity/${code}`), 'the new Jam has an activity entry');
  noErrors(a);
  await closeAll(a);
  await admin('rooms/FRESH3', null);
  await admin('activity/FRESH3', null);
});

await test("Privacy: pictures from unknown sites are never loaded; leaving takes the name off one's songs", async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const outside = [];
  await b.ctx.route('https://tracker.example/**', (r) => { outside.push(r.request().url()); return r.abort(); });
  const code = await startJam(a, 'Anna');
  await addSong(a, 'fake:200000');
  // stored without the rules, like a picture saved before they were tightened
  const put = await fetch(`http://127.0.0.1:9000/rooms/${code}/queue/evil.json?ns=demo-jam-default-rtdb`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: JSON.stringify({ source: 'fake', ref: 'fake:100000', order: 9, title: 'Evil', thumb: 'https://tracker.example/p.png' }),
  });
  assert.ok(put.ok);
  await joinJam(b, code, 'Ben');
  await waitFor(async () => (await b.locator('.qitem').count()) === 2, 'both songs are shown');
  await waitFor(async () => /added by Anna/.test(await b.textContent('#queue')), 'the name is shown');
  // details over the database's limits are trimmed or left out instead of losing the whole song
  await a.evaluate(() => window.__jam.room.addItem({ source: 'fake', ref: 'fake:5', title: 'L'.repeat(300), durationMs: 9e9, thumb: 'https://tracker.example/q.png' }));
  const long = (await a.evaluate(() => window.__jam.room.queue)).find((q) => q.ref === 'fake:5');
  assert.deepEqual([long.title.length, long.durationMs, long.thumb], [200, undefined, undefined]);
  await a.click('#btn-leave');
  await a.waitForSelector('#view-home:not([hidden])');
  await waitFor(async () => !/Anna/.test(await b.textContent('#view-room')), 'the name is gone');
  assert.equal(await b.locator('.qitem').count(), 3, 'the songs stay');
  assert.deepEqual(outside, []);
  assert.deepEqual(a.errors.concat(b.errors), []);
  await closeAll(a, b);
});

await test('Join with typed code, wrong code, remembered name on reload', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await b.goto(BASE + Q);
  await b.fill('#join-code', 'ZZZZZ2');
  await b.click('#form-join button');
  await b.fill('#name-input', 'Ben');
  await b.click('#btn-name');
  await waitFor(async () => (await b.isVisible('#view-home')) && (await b.textContent('#toast')).includes('no Jam'), 'wrong code message');
  await b.fill('#join-code', code.toLowerCase());
  await b.click('#form-join button');
  assert.equal(await b.inputValue('#name-input'), 'Ben', 'name remembered');
  await b.click('#btn-name');
  await b.waitForSelector('#view-room:not([hidden])');
  await b.reload();
  await b.waitForSelector('#view-room:not([hidden])', { timeout: 8000 });
  assert.equal(await b.textContent('#room-code'), code, 'reload goes straight back into the Jam');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Sync: 3 phones stay together through play, pause, seek, skip, auto-advance', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const c = await phone('C', 'iPhone SE');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await joinJam(c, code, 'Cleo');
  const all = [a, b, c];
  await addSong(a, 'fake:20000');
  await addSong(b, 'fake:6000');
  await addSong(c, 'fake:5000');
  await waitFor(async () => (await c.$$('#queue li')).length === 3, 'queue has 3 songs on C');
  // countdown then playback
  await waitFor(async () => (await expected(a)) > 1000, 'playing');
  assert.ok(await b.isVisible('#ic-pause') && !(await b.isVisible('#ic-play')), 'pause icon while playing');
  let worst = 0;
  for (let i = 0; i < 6; i++) {
    await sleep(400);
    const o = await offsets(all);
    worst = Math.max(worst, ...o.map(Math.abs));
  }
  console.log(`   playing: worst offset from shared timeline ${worst} ms`);
  assert.ok(worst <= 400, `phones drifted ${worst} ms`);
  // B pauses: everyone pauses at the same spot
  await b.click('#btn-play');
  await waitFor(async () => (await pb(c)).playing === false, 'C sees pause');
  await sleep(1200);
  const pausedAt = await Promise.all(all.map(fakePos));
  const spread = Math.max(...pausedAt) - Math.min(...pausedAt);
  console.log(`   paused positions spread: ${Math.round(spread)} ms`);
  assert.ok(spread <= 400, `paused spread ${spread}`);
  assert.ok(await a.isVisible('#ic-play'), 'A shows play icon while paused');
  assert.ok(!(await a.isVisible('#ic-pause')), 'A hides pause icon while paused');
  // C seeks to 15 s
  await c.evaluate(() => window.__jam.room.seekTo(15000));
  await sleep(1200);
  const afterSeek = await Promise.all(all.map(fakePos));
  assert.ok(afterSeek.every((x) => Math.abs(x - 15000) < 400), `after seek: ${afterSeek}`);
  // A resumes
  await a.click('#btn-play');
  await sleep(1500);
  const o2 = await offsets(all);
  assert.ok(o2.every((x) => Math.abs(x) <= 400), `after resume ${o2}`);
  // skip to song 2 from C
  const first = (await pb(a)).itemId;
  await c.click('#btn-next');
  await waitFor(async () => (await pb(a)).itemId !== first, 'A moved to song 2');
  // song 2 (6 s) and song 3 (5 s) end by themselves; then the queue ends
  await waitFor(async () => (await pb(b)).ended === true, 'queue ended', 20000);
  assert.equal(await a.textContent('#now-title'), 'The queue has ended');
  // adding a song after the end starts it right away
  await addSong(b, 'fake:4000');
  await waitFor(async () => (await pb(a)).playing === true && !(await pb(a)).ended, 'new song starts after end');
  // prev within 3 s goes back a song; later restarts
  const q = await a.evaluate(() => window.__jam.room.queue.map((x) => x.id));
  assert.equal((await pb(a)).itemId, q[3]);
  await sleep(1600);
  await a.click('#btn-prev');
  await waitFor(async () => (await pb(c)).itemId === q[2], 'prev went back');
  noErrors(...all);
  await closeAll(...all);
});

await test('Two phones pressing Next at the same moment skip only one song', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const s of ['fake:30000', 'fake:30000', 'fake:30000']) await addSong(a, s);
  await waitFor(async () => (await b.$$('#queue li')).length === 3, 'B has queue');
  const q = await a.evaluate(() => window.__jam.room.queue.map((x) => x.id));
  await Promise.all([a.click('#btn-next'), b.click('#btn-next')]);
  await sleep(1500);
  assert.equal((await pb(a)).itemId, q[1], 'only one skip');
  assert.equal((await pb(b)).itemId, q[1]);
  // half a second apart is still "the same moment" for two people
  await a.click('#btn-prev'); // back to the first song (or its start)
  await waitFor(async () => (await pb(b)).itemId === q[0] && (await expected(b)) > 300, 'first song again');
  await a.click('#btn-next');
  await waitFor(async () => (await pb(b)).itemId === q[1], 'B sees the skip');
  await b.click('#btn-next');
  await sleep(500);
  assert.equal((await pb(b)).itemId, q[1], 'still only one skip');
  // once the song plays, or for the same person, Next skips as usual
  await waitFor(async () => (await expected(b)) > 100, 'second song plays');
  await b.click('#btn-next');
  await waitFor(async () => (await pb(a)).itemId === q[2], 'skipped');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Queue: play next, play now, remove (also the playing song)', async () => {
  const a = await phone('A', 'iPhone 15');
  const code = await startJam(a, 'Ana');
  for (const s of ['fake:30000', 'fake:30001', 'fake:30002', 'fake:30003']) await addSong(a, s);
  await waitFor(async () => (await a.$$('#queue li')).length === 4, 'queue 4');
  const q = await a.evaluate(() => window.__jam.room.queue.map((x) => x.id));
  // move last to play next
  await a.click(`#queue li[data-id="${q[3]}"]`);
  await a.click('#item-next');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.map((x) => x.id)))[1] === q[3], 'moved to next');
  // play song 3 now
  await a.click(`#queue li[data-id="${q[2]}"]`);
  await a.click('#item-play');
  await waitFor(async () => (await pb(a)).itemId === q[2], 'play now');
  // remove the playing song: Jam moves on
  await a.click(`#queue li[data-id="${q[2]}"]`);
  await a.click('#item-remove');
  await waitFor(async () => { const b = await pb(a); return (b.itemId !== q[2] || b.ended) && (await a.$$('#queue li')).length === 3; }, 'removed playing song');
  // removing a song that is not playing leaves playback alone
  await a.click(`#queue li[data-id="${q[0]}"]`);
  await a.click('#item-play');
  await waitFor(async () => (await pb(a)).itemId === q[0] && (await expected(a)) > 0, 'playing first');
  await a.click(`#queue li[data-id="${q[1]}"]`);
  await a.click('#item-remove');
  await waitFor(async () => (await a.$$('#queue li')).length === 2, 'removed other song');
  assert.equal((await pb(a)).itemId, q[0]);
  noErrors(a);
  assert.ok(code);
  await closeAll(a);
});

// Drag a song's handle with a real finger (touch events through the browser's input layer),
// so that its middle ends up over the target song's top or bottom edge.
async function touchDrag(page, fromId, targetIdx, edge = 'top', steps = 12) {
  await page.evaluate(() => document.getElementById('queue').scrollIntoView({ block: 'center' }));
  await sleep(100);
  const box = await page.locator(`#queue li[data-id="${fromId}"] .handle`).boundingBox();
  const t = await page.locator('#queue li').nth(targetIdx).boundingBox();
  const toY = edge === 'top' ? t.y + 6 : edge === 'bottom' ? t.y + t.height - 6 : t.y + t.height / 2;
  const x = box.x + box.width / 2; const y0 = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + ((toY - y0) * i) / steps }] });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
const order = (p) => p.evaluate(() => window.__jam.room.queue.map((x) => x.id));
const shown = (p) => p.$$eval('#queue li', (els) => els.map((e) => e.dataset.id));

await test('Queue is rearrangeable: drag on iPhone and Android, Move up/down, synced for everyone', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const s of ['fake:30000', 'fake:30001', 'fake:30002', 'fake:30003', 'fake:30004']) await addSong(a, s);
  await waitFor(async () => (await b.$$('#queue li')).length === 5, 'queue 5 on B');
  const q = await order(a);
  const playing = (await pb(a)).itemId;
  assert.equal(playing, q[0]);

  // iPhone: finger drags the last song up to second place
  await touchDrag(a, q[4], 1, 'top');
  const want1 = [q[0], q[4], q[1], q[2], q[3]];
  await waitFor(async () => JSON.stringify(await order(b)) === JSON.stringify(want1), 'B sees the iPhone drag');
  await waitFor(async () => JSON.stringify(await shown(b)) === JSON.stringify(want1) && JSON.stringify(await shown(a)) === JSON.stringify(want1), 'both lists show it');
  assert.equal(await a.evaluate(() => document.getElementById('dlg-item').open), false, 'dragging does not open the song menu');
  assert.equal((await pb(a)).itemId, playing, 'playback untouched');

  // Android: mouse-style drag moves the second song to the bottom
  await b.evaluate(() => document.getElementById('queue').scrollIntoView({ block: 'center' }));
  await sleep(100);
  const h = await b.locator(`#queue li[data-id="${q[4]}"] .handle`).boundingBox();
  const last = await b.locator('#queue li').nth(4).boundingBox();
  await b.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await b.mouse.down();
  for (let i = 1; i <= 10; i++) { await b.mouse.move(h.x + h.width / 2, h.y + h.height / 2 + ((last.y + last.height - 4 - h.y - h.height / 2) * i) / 10); await sleep(16); }
  await b.mouse.up();
  const want2 = [q[0], q[1], q[2], q[3], q[4]];
  await waitFor(async () => JSON.stringify(await order(a)) === JSON.stringify(want2), 'A sees the Android drag');
  await waitFor(async () => JSON.stringify(await shown(a)) === JSON.stringify(want2), 'A list shows it');

  // the playing song can be moved too, and keeps playing; the next song follows the new order
  await touchDrag(a, q[0], 2, 'bottom');
  const want3 = [q[1], q[2], q[0], q[3], q[4]];
  await waitFor(async () => JSON.stringify(await order(b)) === JSON.stringify(want3), 'playing song moved');
  assert.equal((await pb(b)).itemId, q[0], 'still playing the same song');
  await b.click('#btn-next');
  await waitFor(async () => (await pb(a)).itemId === q[3], 'Next plays the song after it in the new order');

  // a drag that ends where it started changes nothing; a tap on the song still opens the menu
  await touchDrag(a, q[2], 1, 'middle', 3);
  await sleep(300);
  assert.deepEqual(await order(b), want3);
  await a.click(`#queue li[data-id="${q[4]}"] .qtext`);
  await waitFor(() => a.evaluate(() => document.getElementById('dlg-item').open), 'menu opens on tap');
  assert.equal(await a.isVisible('#item-down'), false, 'last song has no Move down');
  await a.click('#item-up');
  const want4 = [q[1], q[2], q[0], q[4], q[3]];
  await waitFor(async () => JSON.stringify(await order(b)) === JSON.stringify(want4), 'Move up synced');
  await b.click(`#queue li[data-id="${q[1]}"] .qtext`);
  await waitFor(() => b.evaluate(() => document.getElementById('dlg-item').open), 'menu opens on B');
  assert.equal(await b.isVisible('#item-up'), false, 'first song has no Move up');
  await b.click('#item-down');
  const want5 = [q[2], q[1], q[0], q[4], q[3]];
  await waitFor(async () => JSON.stringify(await order(a)) === JSON.stringify(want5), 'Move down synced');

  // a song added by the other phone during a drag does not break the drag
  await a.evaluate(() => document.getElementById('queue').scrollIntoView({ block: 'center' }));
  await sleep(100);
  const box = await a.locator(`#queue li[data-id="${q[3]}"] .handle`).boundingBox();
  const cdp = await a.context().newCDPSession(a);
  const x = box.x + box.width / 2; const y0 = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 - 20 }] });
  await addSong(b, 'fake:30005');
  await sleep(500);
  const top = await a.locator('#queue li').nth(0).boundingBox();
  for (let i = 1; i <= 8; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 - 20 + ((top.y + 4 - y0 + 20) * i) / 8 }] }); await sleep(16); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  await waitFor(async () => { const o = await order(b); return o.length === 6 && o[0] === q[3]; }, 'drag during an update lands on top, new song kept');
  await waitFor(async () => JSON.stringify(await shown(a)) === JSON.stringify(await order(a)) && (await shown(a)).length === 6, 'A list matches after the drag');

  // after very many moves between the same two songs, the queue is renumbered and still right
  await a.evaluate(async () => {
    const { room } = window.__jam;
    const ids = room.queue.map((x) => x.id);
    for (let i = 0; i < 70; i++) await room.moveTo(ids[i % 2 ? 1 : 2], 1);
  });
  // the gap between song 1 and the moved song halves each time, so this forced a renumbering
  // (without renumbering, 70 halvings would leave gaps far below 1e-9 and break the order)
  const gaps = await b.evaluate(() => { const o = window.__jam.room.queue.map((x) => x.order); return o.slice(1).map((v, i) => v - o[i]); });
  assert.ok(Math.min(...gaps) > 1e-9, `renumbered, gaps: ${gaps}`);
  await waitFor(async () => { const o = await order(b); return o.length === 6 && new Set(o).size === 6; }, 'many moves still a valid queue');
  const orders = await b.evaluate(() => window.__jam.room.queue.map((x) => x.order));
  assert.ok(orders.every((v, i) => i === 0 || v > orders[i - 1]), `orders strictly increasing: ${orders}`);

  noErrors(a, b);
  await closeAll(a, b);
});

await test('Phone that goes offline catches up when back', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'fake:60000');
  await waitFor(async () => (await expected(b)) > 500, 'B playing');
  await b.ctx.setOffline(true);
  await a.evaluate(() => window.__jam.room.seekTo(40000));
  await sleep(1500);
  await b.ctx.setOffline(false);
  await waitFor(async () => Math.abs((await fakePos(b)) - (await expected(a))) < 500, 'B caught up after reconnect', 20000);
  noErrors(a);
  await closeAll(a, b);
});

await test('YouTube: synced playback, title filled in, embed-blocked video skipped', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'https://youtu.be/dQw4w9WgXcQ?si=share');
  await addSong(b, 'https://www.youtube.com/watch?v=NOEMBED0000');
  await addSong(b, 'https://music.youtube.com/watch?v=bbbbbbbbbbb&feature=share');
  const ytPos = (p) => p.evaluate(() => window.__yt.getCurrentTime() * 1000);
  await waitFor(async () => (await expected(a)) > 1500, 'YouTube playing');
  await sleep(2500);
  let worst = 0;
  for (let i = 0; i < 5; i++) {
    await sleep(300);
    worst = Math.max(worst, ...(await offsets([a, b], ytPos)).map(Math.abs));
  }
  console.log(`   YouTube worst offset ${worst} ms`);
  assert.ok(worst <= 450, `YouTube drift ${worst}`);
  await waitFor(async () => (await a.textContent('#now-title')) === 'Video dQw4w9WgXcQ', 'title from player');
  const item = await a.evaluate(() => window.__jam.room.queue[0]);
  assert.equal(item.durationMs, 30000);
  assert.equal(item.thumb, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  // jump near the end: the blocked video is skipped and the third plays
  await a.evaluate(() => window.__jam.room.seekTo(28500));
  await waitFor(async () => {
    const q = await b.evaluate(() => window.__jam.room.queue);
    return q[1].unplayable && (await pb(b)).itemId === q[2].id;
  }, 'blocked video skipped', 15000).catch(async (e) => { console.log('A calls', await a.evaluate(() => window.__yt.calls.join(',') + ' state ' + window.__yt.state + ' vid ' + window.__yt.videoId)); console.log(JSON.stringify(await pb(a))); throw e; });
  // pause stops the video on both phones
  await waitFor(async () => (await expected(a)) > 1000, 'third video playing', 8000).catch(async (e) => {
    console.log(JSON.stringify(await pb(a)), JSON.stringify(await a.evaluate(() => window.__jam.room.queue.map((x) => [x.ref, x.unplayable || '']))));
    throw e;
  });
  await a.click('#btn-play');
  await sleep(800);
  const st = await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.getPlayerState())));
  assert.deepEqual(st, [2, 2], 'both paused');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('YouTube stays smooth on a slow Android phone: no repeated seeking, tight sync', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7', { ytSlow: true });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  // First song: each phone learns its own start delay.
  await addSong(a, 'https://youtu.be/aaaaaaaaaaa');
  await addSong(a, 'https://youtu.be/LONGLONGLON');
  // Where the sound really is, read together with the shared position. The slow phone's own
  // clock only moves every 250 ms, so asking that would add up to 250 ms of measuring error.
  const offs = (phones) => Promise.all(phones.map((p) => p.evaluate(() => {
    const { room, serverNow } = window.__jam;
    const b = room.data.playback;
    return Math.round(window.__yt._now() * 1000 - (b.positionMs + serverNow() - b.at));
  })));
  const q = await a.evaluate(() => window.__jam.room.queue.map((x) => x.id));
  // each new song lines every phone up once, in its first seconds
  await waitFor(async () => (await expected(a)) > 7000, 'first song 7 s in', 15000);
  const first = (await offs([a, b])).map(Math.abs);
  console.log(`   first song after its start check: ${first} ms`);
  assert.ok(Math.max(...first) <= 300, `first song lined up at its start: ${first}`);
  await waitFor(async () => (await pb(a)).itemId === q[1] && (await expected(a)) > 0, 'second song started', 25000);
  await sleep(4000);
  const seeksBefore = await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.seeks || 0)));
  let worst = 0;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    worst = Math.max(worst, ...(await offs([a, b])).map(Math.abs));
  }
  const seeksAfter = await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.seeks || 0)));
  const extraSeeks = seeksAfter.map((x, i) => x - seeksBefore[i]);
  console.log(`   slow phone: worst offset ${worst} ms over 10 s, seeks during that time ${extraSeeks}`);
  assert.deepEqual(extraSeeks, [0, 0], 'no seeking (= no stutter) once settled');
  assert.ok(worst <= 300, `drift ${worst} ms`);
  // a pause and resume lands in sync again without a seek storm
  await a.click('#btn-play');
  await sleep(1500);
  await a.click('#btn-play');
  await sleep(7000);
  const s2 = await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.seeks || 0)));
  assert.ok(s2[1] - seeksAfter[1] <= 2, `resume used ${s2[1] - seeksAfter[1]} seeks on the slow phone`);
  const off = (await offs([a, b])).map(Math.abs);
  assert.ok(Math.max(...off) <= 450, `after resume ${off}`);
  const rateCalls = await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.calls.filter((c) => c.startsWith('rate:')).length)));
  assert.deepEqual(rateCalls, [0, 0], 'playback speed never changed');
  // the slow phone falls 5 s behind (e.g. a network stall): left alone, no interruption
  const before = await b.evaluate(() => window.__yt.seeks);
  await b.evaluate(() => { const y = window.__yt; y.base = y._now() - 5; y.since = performance.now(); });
  await sleep(5000);
  assert.equal(await b.evaluate(() => window.__yt.seeks), before, 'no seek for 5 s apart');
  // 31 s behind: pulled back once
  await b.evaluate(() => { const y = window.__yt; y.base = Math.max(0, y._now() - 31); y.since = performance.now(); });
  await a.evaluate(() => window.__jam.room.seekTo(60000));
  await sleep(300);
  await b.evaluate(() => { const y = window.__yt; y.base = Math.max(0, y._now() - 31); y.since = performance.now(); });
  await waitFor(async () => Math.abs((await offs([b]))[0]) < 600, 'pulled back after 30+ s apart', 12000);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('YouTube on a phone that needs a tap: shows hint, tap starts it in sync', async () => {
  const a = await phone('A', 'iPhone 15', { ytBlock: 'ios' });
  await startJam(a, 'Ana');
  await addSong(a, 'https://youtu.be/dQw4w9WgXcQ');
  await waitFor(async () => (await a.isVisible('#status')) && (await a.textContent('#status-text')).includes('waiting for a tap'), 'tap hint', 10000);
  await a.click('#yt-fake');
  await waitFor(async () => !(await a.isVisible('#status')), 'hint gone');
  await sleep(3000);
  const off = await offsets([a], (p) => p.evaluate(() => window.__yt.getCurrentTime() * 1000));
  assert.ok(Math.abs(off[0]) <= 450, `after tap offset ${off} calls ${await a.evaluate(() => window.__yt.calls.join(','))}`);
  noErrors(a);
  await closeAll(a);
});

await test('Android: no tap on the video needed; any tap in Jam (or Start sound) starts it', async () => {
  // Note: Playwright's evaluate() counts as a tap, so phone A is only driven by real
  // clicks until sound has started; songs are added from phone B.
  const a = await phone('A', 'Pixel 7', { ytBlock: true });
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await a.goto(`${BASE}${Q}&r=${code}`); // reopened page: no tap since it loaded
  await a.waitForSelector('#view-room:not([hidden])');
  await sleep(6000);
  await b.evaluate(() => window.__jam.room.addItem({ source: 'youtube', ref: 'LONGLONGLON' }));
  await waitFor(async () => (await a.isVisible('#status-btn')) && (await a.textContent('#status-btn')) === 'Start sound', 'Start sound button', 12000).catch(async (e) => {
    console.log('calls', await a.evaluate(() => JSON.stringify(window.__yt && window.__yt.calls)), await a.evaluate(() => window.__ytBlockPlay));
    throw e;
  });
  await a.click('#status-btn');
  await waitFor(async () => !(await a.isVisible('#status')), 'hint gone', 5000);
  assert.ok(/autoplay/.test(await a.evaluate(() => window.__ytFrameAllow)), 'iframe allows autoplay');
  assert.equal(await a.evaluate(() => window.__yt.getPlayerState()), 1, 'plays after tapping Start sound');
  assert.ok(!(await a.evaluate(() => window.__yt.calls.includes('tap-on-video'))), 'video itself never tapped');
  await sleep(3500);
  const off = (await offsets([a], (p) => p.evaluate(() => window.__yt.getCurrentTime() * 1000)))[0];
  assert.ok(Math.abs(off) < 450, `in sync after start: ${off}`);
  // next song: starts by itself, no tap
  await b.evaluate(() => window.__jam.room.addItem({ source: 'youtube', ref: 'aaaaaaaaaaa' }));
  await sleep(500);
  await b.evaluate(() => window.__jam.room.next());
  await waitFor(async () => (await a.evaluate(() => window.__yt.videoId)) === 'aaaaaaaaaaa' && (await a.evaluate(() => window.__yt.getPlayerState())) === 1, 'next song plays without a tap', 8000);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Android: a tap anywhere in Jam also starts sound', async () => {
  const a = await phone('A', 'Pixel 7', { ytBlock: true });
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await a.goto(`${BASE}${Q}&r=${code}`);
  await a.waitForSelector('#view-room:not([hidden])');
  await sleep(6000);
  await b.evaluate(() => window.__jam.room.addItem({ source: 'youtube', ref: 'LONGLONGLON' }));
  await waitFor(async () => (await a.isVisible('#status-btn')), 'waiting for a tap', 12000);
  await a.click('.section-head h3'); // the "Queue" heading, not a button
  await waitFor(async () => !(await a.isVisible('#status')), 'sound started from a tap anywhere', 5000);
  assert.equal(await a.evaluate(() => window.__yt.getPlayerState()), 1);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Spotify: sign-in (PKCE), plays in each phone\'s Spotify app, pause, drift fix, switch to YouTube', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  // Ben has no Spotify yet: adds a Spotify link, title comes from oEmbed
  await addSong(b, 'https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT?si=abc');
  await waitFor(async () => (await b.textContent('#status-text')).includes('Connect Spotify'), 'B asked to connect');
  assert.equal(await b.textContent('#now-title'), 'Oembed Song');
  // Ana connects Spotify from the queue header button
  await a.click('#btn-spotify');
  await a.waitForSelector('#view-room:not([hidden])');
  assert.ok(a.sp.calls.includes('token') && !a.sp.calls.includes('token-rejected'), `PKCE token exchange: ${a.sp.calls}`);
  assert.equal(a.sp.scope, 'user-read-playback-state user-modify-playback-state');
  assert.equal(await a.textContent('#room-code'), code, 'back in the same Jam after sign-in');
  await waitFor(() => a.sp.player.playing && a.sp.player.trackId === '4cOdK2wGLETKBW3PvgPWqT', 'A\'s Spotify plays the track', 10000);
  // metadata from the Spotify API (Ana is signed in)
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue[0].durationMs)) === 30000, 'duration filled');
  const off = Math.round(a.sp.pos() - (await expected(a)));
  console.log(`   Spotify start offset ${off} ms`);
  assert.ok(Math.abs(off) < 600, `start offset ${off}`);
  // Ben connects too
  await b.click('#status-btn');
  await b.waitForSelector('#view-room:not([hidden])');
  await waitFor(() => b.sp.player.playing, 'B\'s Spotify plays', 10000);
  const both = Math.abs(a.sp.pos() - b.sp.pos());
  console.log(`   Spotify A vs B ${Math.round(both)} ms`);
  assert.ok(both < 800, `A vs B ${both}`);
  // Ben's Spotify drifts 5 s mid-song: left alone (only 30 s or more is pulled back)
  await sleep(4000); // past the song-start line-up
  const seeks0 = b.sp.calls.filter((c) => c.startsWith('PUT /me/player/seek')).length;
  b.sp.player.base -= 5000;
  await sleep(9000);
  assert.equal(b.sp.calls.filter((c) => c.startsWith('PUT /me/player/seek')).length, seeks0, 'no seek below 30 s');
  assert.ok(Math.abs(b.sp.pos() - a.sp.pos() + 5000) < 400, 'still 5 s apart, untouched');
  // 35 s apart: pulled back together
  b.sp.player.base -= 30000;
  await waitFor(() => Math.abs(b.sp.pos() - a.sp.pos()) < 1300, 'drift of 35 s corrected', 15000);
  assert.ok(b.sp.calls.some((c) => c.startsWith('PUT /me/player/seek')), 'used seek');
  // an explicit seek by Ana reaches Ben's Spotify at once
  await a.evaluate(() => window.__jam.room.seekTo(20000));
  await waitFor(() => Math.abs(b.sp.pos() - 20000) < 1500 && Math.abs(a.sp.pos() - 20000) < 1500, 'explicit seek applied on both', 8000);
  // pause from A
  await a.click('#btn-play');
  await waitFor(() => !a.sp.player.playing && !b.sp.player.playing, 'both Spotify apps paused');
  // add a YouTube video and skip to it: Spotify is paused, video plays
  await a.click('#btn-play');
  await waitFor(() => a.sp.player.playing, 'resumed');
  await addSong(a, 'https://youtu.be/aaaaaaaaaaa');
  await b.click('#btn-next');
  await waitFor(() => !a.sp.player.playing && !b.sp.player.playing, 'Spotify paused for YouTube');
  await waitFor(async () => (await a.evaluate(() => window.__yt && window.__yt.getPlayerState())) === 1, 'video plays');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Spotify: a phone that starts a song late is lined up once at the song start', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7', { spotify: new SpotifyMock({ startDelayMs: 1200 }) }); // slow phone: its Spotify starts 1.2 s late
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const p of [a, b]) { await p.click('#btn-spotify'); await p.waitForSelector('#view-room:not([hidden])'); }
  await addSong(a, 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');
  await waitFor(() => a.sp.player.playing && b.sp.player.playing, 'both play', 10000);
  await sleep(1000);
  const early = Math.round(a.sp.pos() - b.sp.pos());
  await waitFor(() => Math.abs(a.sp.pos() - b.sp.pos()) < 500, 'lined up at the song start', 9000);
  const seeksAtStart = b.sp.calls.filter((c) => c.startsWith('PUT /me/player/seek')).length;
  console.log(`   B started ${early} ms behind, then lined up with ${seeksAtStart} seek`);
  assert.ok(seeksAtStart <= 2, 'one line-up, not repeated corrections');
  await sleep(8000);
  assert.equal(b.sp.calls.filter((c) => c.startsWith('PUT /me/player/seek')).length, seeksAtStart, 'left alone during the song');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Spotify problems are explained: no device, no Premium', async () => {
  const a = await phone('A', 'iPhone 15', { spotify: new SpotifyMock({ devices: false }) });
  const b = await phone('B', 'Pixel 7', { spotify: new SpotifyMock({ premium: false }) });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await a.click('#btn-spotify');
  await a.waitForSelector('#view-room:not([hidden])');
  await b.click('#btn-spotify');
  await b.waitForSelector('#view-room:not([hidden])');
  await addSong(a, 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');
  await waitFor(async () => (await a.textContent('#status-text')).includes('Open the Spotify app'), 'A: open Spotify', 10000);
  assert.equal(await a.getAttribute('#status-link', 'href'), 'spotify:');
  await waitFor(async () => (await b.textContent('#status-text')).includes('Connect Spotify (Premium)'), 'B (free account, no YouTube key): explained', 10000);
  assert.ok(await b.evaluate(() => localStorage.getItem('jam.spotify.free') === '1'), 'free account remembered');
  // Ana opens Spotify: device appears, playback starts
  a.sp.devices = true;
  await waitFor(() => a.sp.player.playing, 'A plays after opening Spotify', 10000);
  await waitFor(async () => !(await a.isVisible('#status')), 'hint cleared');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Spotify without Premium: free and no-Spotify phones hear the YouTube version, in sync', async () => {
  const a = await phone('A', 'iPhone 15', { ytKey: 'test-yt-key' });                                  // Premium
  const b = await phone('B', 'Pixel 7', { ytKey: 'test-yt-key', spotify: new SpotifyMock({ premium: false }) }); // free
  const c = await phone('C', 'iPhone SE', { ytKey: 'test-yt-key' });                                  // no Spotify
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await joinJam(c, code, 'Cleo');
  await a.click('#btn-spotify'); await a.waitForSelector('#view-room:not([hidden])');
  await b.click('#btn-spotify'); await b.waitForSelector('#view-room:not([hidden])');
  // Cleo (no Spotify) adds the Spotify link: title from oEmbed, YouTube version found at once
  await addSong(c, 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue[0]?.ytMatch)) === 'TOPICAUDIO1', 'best match = official audio with the same length');
  await waitFor(() => a.sp.player.playing, 'Premium phone plays in Spotify', 10000);
  await waitFor(async () => (await c.evaluate(() => window.__yt && window.__yt.getPlayerState())) === 1, 'no-Spotify phone plays the YouTube version', 10000);
  await waitFor(async () => (await b.evaluate(() => window.__yt && window.__yt.videoId)) === 'TOPICAUDIO1' && (await b.evaluate(() => window.__yt.getPlayerState())) === 1, 'free phone switched to the YouTube version', 15000);
  assert.ok((await c.textContent('#status-text')).includes('YouTube version'), 'C told why');
  assert.ok(!b.sp.player.playing, 'free phone Spotify app not playing');
  await sleep(6000);
  const yt = async (p) => p.evaluate(() => window.__yt.getCurrentTime() * 1000);
  const [ea, pc, eb, pb2] = [await expected(a), await yt(c), await expected(b), await yt(b)];
  const spOff = Math.round(a.sp.pos() - ea);
  console.log(`   Spotify (A) ${spOff} ms, YouTube version on B ${Math.round(pb2 - eb)} ms, on C ${Math.round(pc - (await expected(c)))} ms from the shared timeline`);
  assert.ok(Math.abs(spOff) < 600 && Math.abs(pb2 - eb) < 400, 'all in sync');
  // pause from the no-Spotify phone pauses everyone
  await c.click('#btn-play');
  await waitFor(async () => !a.sp.player.playing && (await b.evaluate(() => window.__yt.getPlayerState())) === 2, 'paused everywhere');
  noErrors(a, b, c);
  await closeAll(a, b, c);
});

await test('No Spotify set up at all: Spotify links play as YouTube versions; asks for the name if needed', async () => {
  const sp = new SpotifyMock(); sp.noOembed = true;
  const a = await phone('A', 'Pixel 7', { ytKey: 'test-yt-key', spotify: sp });
  await a.route('**/jam/js/config.js', (r) => r.fulfill({ contentType: 'text/javascript', body: "export const CONFIG = { firebase: null, spotifyClientId: '', youtubeApiKey: 'test-yt-key' };" }));
  await startJam(a, 'Ana');
  assert.ok(!(await a.isVisible('#btn-spotify')), 'no Connect Spotify button without a Client ID');
  await a.click('#btn-add');
  await a.fill('#add-input', 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => (await a.textContent('#add-error')).includes('Type the song and artist'), 'asks for the name');
  await a.fill('#tidal-title', 'Never Gonna Give You Up - Rick Astley');
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => !(await a.evaluate(() => document.getElementById('dlg-add').open)), 'added');
  const it = await a.evaluate(() => window.__jam.room.queue[0]);
  assert.equal(it.title, 'Never Gonna Give You Up - Rick Astley');
  assert.ok(it.ytMatch && it.ytMatch !== 'none', `matched ${it.ytMatch}`);
  await waitFor(async () => (await a.evaluate(() => window.__yt && window.__yt.getPlayerState())) === 1, 'plays the YouTube version', 10000);
  assert.ok(!(await a.isVisible('#status-btn')), 'no Spotify button offered');
  noErrors(a);
  await closeAll(a);
});

await test('Screen locked: Spotify plays on through the next songs, Jam catches up without restarting', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const p of [a, b]) { await p.click('#btn-spotify'); await p.waitForSelector('#view-room:not([hidden])'); }
  await addSong(a, 'spotify:track:SHORT1aaaaaaaaaaaaaaaa');
  await addSong(a, 'spotify:track:SHORT2bbbbbbbbbbbbbbbb');
  await addSong(a, 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.length)) === 3, 'queue');
  // the third song may be added after the first started: re-handover happens on the next song change
  await waitFor(() => a.sp.player.playing && b.sp.player.playing, 'both play', 10000);
  await sleep(1000);
  // both phones "lock": Jam stops running (pages closed), the Spotify apps keep playing
  const [spA, spB] = [a.sp, b.sp];
  const queueUris = spA.player.uris;
  console.log(`   handed to Spotify: ${queueUris.length} songs`);
  await a.close(); await b.close();
  await sleep(14000); // song 1 (9 s) ends, song 2 starts in the Spotify apps
  spA.normalize(); spB.normalize();
  assert.equal(spA.player.trackId, 'SHORT2bbbbbbbbbbbbbbbb', 'A\'s Spotify moved on by itself');
  assert.equal(spB.player.trackId, 'SHORT2bbbbbbbbbbbbbbbb');
  const drift = Math.abs(spA.pos() - spB.pos());
  assert.ok(drift < 300, `still together while locked: ${drift} ms`);
  // A unlocks: Jam catches up to song 2 at the right spot and does NOT restart Spotify
  const playsBefore = spA.plays;
  const a2 = await spA.ctx.newPage();
  a2.errors = []; a2.on('pageerror', (e) => a2.errors.push(String(e))); a2.label = 'A2'; a2.ctx = spA.ctx;
  await a2.goto(`${BASE}${Q}&r=${code}`);
  await a2.waitForSelector('#view-room:not([hidden])');
  const q = await a2.evaluate(() => window.__jam.room.queue.map((x) => x.id));
  await waitFor(async () => (await pb(a2)).itemId === q[1], 'timeline caught up to song 2', 8000);
  const off = Math.round(spA.pos() - (await expected(a2)));
  console.log(`   after unlock: Spotify vs shared timeline ${off} ms, restarts ${spA.plays - playsBefore}`);
  assert.ok(Math.abs(off) < 1500, `timeline matches what Spotify played: ${off}`);
  await sleep(6000);
  assert.equal(spA.plays - playsBefore, 0, `Spotify was adopted, not restarted: ${spA.calls.slice(-8).join(' | ')}`);
  noErrors(a2);
  await spA.ctx.close(); await spB.ctx.close();
});

await test('Spotify search adds songs', async () => {
  const a = await phone('A', 'Pixel 7');
  await startJam(a, 'Ana');
  await a.click('#btn-spotify');
  await a.waitForSelector('#view-room:not([hidden])');
  await a.click('#btn-add');
  assert.equal(await a.getAttribute('#add-input', 'placeholder'), 'Search Spotify, or paste a link');
  await a.fill('#add-input', 'some song');
  await a.waitForSelector('#results li');
  await a.click('#results li >> nth=1');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.length)) === 1, 'search result added');
  assert.equal(await a.evaluate(() => window.__jam.room.queue[0].ref), 'SEARCH1111111111111111');
  noErrors(a);
  await closeAll(a);
});

const ytPos = (p) => p.evaluate(() => (window.__yt ? window.__yt.getCurrentTime() * 1000 : null));
const ytState = (p) => p.evaluate(() => (window.__yt ? window.__yt.getPlayerState() : null));
const SONG = 'Never Gonna Give You Up - Rick Astley';

await test('TIDAL plays by itself on every phone: start, pause, seek, skip, auto-advance, in sync', async () => {
  const a = await phone('A', 'iPhone 15', { ytKey: 'test-yt-key' });
  const b = await phone('B', 'Pixel 7', { ytKey: 'test-yt-key' });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'https://tidal.com/browse/track/77646169', { tidalTitle: SONG });
  await addSong(b, 'https://listen.tidal.com/track/222', { tidalTitle: SONG });
  await addSong(b, 'https://youtu.be/aaaaaaaaaaa');
  const q = await waitFor(async () => { const x = await a.evaluate(() => window.__jam.room.queue); return x.length === 3 && x; }, 'A sees 3 songs');
  assert.equal(q[0].ytMatch, 'TOPICAUDIO1', 'official audio picked');
  assert.equal(q[0].durationMs, 30000, 'length known without typing it');
  const lead = (await pb(a)).at - q[0].addedAt;
  assert.ok(lead < 4000, `starts right away, no long countdown (${lead} ms)`);
  // starts on both phones without anyone pressing anything
  await waitFor(async () => (await ytState(a)) === 1 && (await ytState(b)) === 1, 'plays on both phones');
  assert.equal(await a.textContent('#now-title'), SONG, 'keeps the typed name');
  assert.ok((await b.textContent('#status-text')).includes('YouTube version of this TIDAL song'), 'says where the sound is from');
  assert.ok(!(await b.isVisible('#status-link')) && !(await b.isVisible('#status-btn')), 'nothing to press');
  await sleep(3000);
  for (const o of await offsets([a, b], ytPos)) assert.ok(Math.abs(o) < 300, `in sync at the start (${o} ms)`);
  // pause and resume from the other phone
  await b.click('#btn-play');
  await waitFor(async () => (await ytState(a)) === 2 && (await ytState(b)) === 2, 'paused on both');
  await a.click('#btn-play');
  await waitFor(async () => (await ytState(a)) === 1 && (await ytState(b)) === 1, 'resumed on both');
  // seek with the slider
  assert.ok(await a.isEnabled('#seek'), 'seeking works for TIDAL songs');
  await a.evaluate(() => { const s = document.getElementById('seek'); s.value = '600'; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); });
  await waitFor(async () => (await ytPos(b)) > 17500, 'B followed the seek');
  await sleep(1500);
  for (const o of await offsets([a, b], ytPos)) assert.ok(Math.abs(o) < 600, `in sync after seeking (${o} ms)`);
  // the end of the song starts the next TIDAL song by itself, on both
  await b.evaluate(() => window.__jam.room.seekTo(27000));
  await waitFor(async () => (await pb(a)).itemId === q[1].id, 'moved on by itself', 8000);
  await waitFor(async () => (await ytState(a)) === 1 && (await ytState(b)) === 1 && (await ytPos(a)) < 10000 && (await ytPos(b)) < 10000, 'next TIDAL song plays on both');
  await waitFor(async () => (await b.getAttribute('#queue li.current', 'data-id')) === q[1].id, 'the queue marks the new song');
  // skip to a normal YouTube video and back
  await a.click('#btn-next');
  await waitFor(async () => (await a.evaluate(() => window.__yt.videoId)) === 'aaaaaaaaaaa' && (await b.evaluate(() => window.__yt.videoId)) === 'aaaaaaaaaaa', 'skipped to YouTube');
  await b.click('#btn-prev');
  await waitFor(async () => (await pb(a)).itemId === q[1].id && (await a.evaluate(() => window.__yt.videoId)) === 'TOPICAUDIO1', 'back to TIDAL');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('TIDAL: asks for the name, explains a missing version, remembers songs', async () => {
  const a = await phone('A', 'Pixel 7', { ytKey: 'test-yt-key' });
  await startJam(a, 'Ana');
  const searches = () => a.ytData.filter((x) => x.startsWith('search:')).length;
  const inDialog = () => a.evaluate(() => document.getElementById('dlg-add').open);
  await a.click('#btn-add');
  await a.waitForFunction(() => document.activeElement?.id === 'add-input'); // the sheet focuses it once open
  await a.fill('#add-input', 'https://tidal.com/track/333');
  assert.ok(await a.isVisible('#tidal-title'), 'name field shown');
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => (await a.textContent('#add-error')).includes('Type the song and artist'), 'asks for the name');
  await a.fill('#tidal-title', 'nothing like this');
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => (await a.textContent('#add-error')).includes('No YouTube version'), 'explains that nothing was found');
  assert.equal(await a.evaluate(() => window.__jam.room.queue.length), 0, 'no silent song added');
  await a.fill('#tidal-title', SONG);
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => !(await inDialog()), 'added');
  // same song again: name filled in, no new search
  const before = searches();
  await a.click('#btn-add');
  await a.fill('#add-input', 'https://tidal.com/browse/track/333');
  assert.equal(await a.inputValue('#tidal-title'), SONG, 'name remembered');
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => !(await inDialog()), 'added again');
  assert.equal(searches(), before, 'no second YouTube search for the same song');
  // Android share sheet: the Add sheet opens with the link, only the name is missing
  await a.goto(`${BASE}?test=1&emu=127.0.0.1:9000&text=${encodeURIComponent('https://tidal.com/track/334')}`);
  await a.waitForSelector('#dlg-add[open]');
  await waitFor(async () => (await a.inputValue('#add-input')).includes('tidal.com/track/334'), 'link kept');
  await a.fill('#tidal-title', SONG);
  await a.click('#form-add button[type=submit]');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.length)) === 3, 'shared song added');
  noErrors(a);
  await closeAll(a);
});

// The TIDAL lookup and YouTube, with a studio, a live and a remix version of the same song.
async function installTidalWorld(page) {
  const calls = { lookup: 0, search: [] };
  const SONGS = {
    1: { title: 'Song X', version: '', isrc: 'AAA000000001', durationMs: 30000 },
    2: { title: 'Song X', version: 'Live', isrc: 'AAA000000002', durationMs: 31000 },
    3: { title: 'Song X', version: 'Some DJ Remix', isrc: 'AAA000000003', durationMs: 30000 },
    4: { title: 'Song X', version: 'Demo', isrc: 'AAA000000004', durationMs: 30000 },
  };
  const label = (title, album) => `Provided to YouTube by Label\n\n${title} · Band\n\n${album}\n\n℗ 2020 Label`;
  const VIDEOS = {
    studioaudio: ['Song X', 'Band - Topic', 'PT30S', label('Song X', 'Album')],
    liveaudio01: ['Song X (Live)', 'Band - Topic', 'PT31S', label('Song X (Live)', 'Album')],
    remixaudio1: ['Song X (Some DJ Remix)', 'Band - Topic', 'PT30S', label('Song X (Some DJ Remix)', 'Album')],
    fanupload01: ['Band - Song X (Demo)', 'Some Fan', 'PT30S', 'my favourite'],
  };
  const cors = { 'Access-Control-Allow-Origin': '*' };
  await page.route('https://lookup.test/track/*', (r) => {
    calls.lookup++;
    if (calls.down) return r.fulfill({ status: 502, headers: cors, body: '{}' });
    const s = SONGS[r.request().url().split('/').pop()];
    return r.fulfill({ status: s ? 200 : 404, headers: cors, contentType: 'application/json', body: JSON.stringify(s ? { ...s, artists: ['Band'], album: 'Album', country: 'CH' } : {}) });
  });
  await page.route('https://www.googleapis.com/youtube/v3/**', (r) => {
    const u = new URL(r.request().url());
    const json = (items) => r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ items }) });
    const item = (id) => ({ title: VIDEOS[id][0], channelTitle: VIDEOS[id][1], description: VIDEOS[id][3] });
    if (u.pathname.endsWith('/search')) {
      calls.search.push(u.searchParams.get('q'));
      return json(Object.keys(VIDEOS).map((id) => ({ id: { videoId: id }, snippet: item(id) })));
    }
    return json(u.searchParams.get('id').split(',').map((id) => ({ id, snippet: item(id), contentDetails: { duration: VIDEOS[id][2] }, status: { embeddable: true } })));
  });
  return calls;
}

await test('TIDAL link alone: exactly that version plays, nothing to type, honest when there is none', async () => {
  const opts = { ytKey: 'test-yt-key', tidalLookup: 'https://lookup.test' };
  const a = await phone('A', 'iPhone 15', opts);
  const b = await phone('B', 'Pixel 7', opts);
  const calls = await installTidalWorld(a);
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  const paste = async (n) => {
    if (!(await a.evaluate(() => document.getElementById('dlg-add').open))) {
      await a.click('#btn-add');
      await a.waitForFunction(() => document.activeElement?.id === 'add-input'); // the sheet focuses it once open
    }
    await a.fill('#add-input', `https://tidal.com/track/${n}/u`);
    assert.ok(!(await a.isVisible('#tidal-title')), 'no name to type');
    await a.click('#btn-add-submit');
  };
  const queue = () => b.evaluate(() => window.__jam.room.queue.map((x) => [x.ytMatch, x.title, x.artist, x.durationMs]));
  for (const n of [1, 2, 3]) {
    await paste(n);
    await waitFor(async () => (await queue()).length === n, `song ${n} added`);
    await a.waitForFunction(() => !document.getElementById('dlg-add').open);
  }
  assert.deepEqual(await queue(), [
    ['studioaudio', 'Song X', 'Band', 30000],
    ['liveaudio01', 'Song X (Live)', 'Band', 31000],
    ['remixaudio1', 'Song X (Some DJ Remix)', 'Band', 30000],
  ]);
  assert.deepEqual(calls.search, ['AAA000000001', 'AAA000000002', 'AAA000000003'], 'one search per song, by recording code');
  await waitFor(async () => (await ytState(a)) === 1 && (await ytState(b)) === 1, 'plays on both phones');
  assert.equal(await b.evaluate(() => window.__yt.videoId), 'studioaudio');
  // the same song again is free
  await paste(1);
  await waitFor(async () => (await queue()).length === 4, 'added again');
  assert.equal(calls.search.length, 3);
  assert.equal(calls.lookup, 3);
  await a.waitForFunction(() => !document.getElementById('dlg-add').open);
  // only a fan upload exists: refused, and the song is named
  await paste(4);
  await waitFor(async () => (await a.textContent('#add-error')).includes('“Song X (Demo)” by Band isn’t on YouTube in exactly this version'), 'says there is no same version');
  await paste(99);
  await waitFor(async () => (await a.textContent('#add-error')).includes('TIDAL doesn’t know this song'), 'unknown song explained');
  calls.down = true;
  await paste(4);
  await waitFor(async () => (await a.textContent('#add-error')).includes('can’t reach TIDAL'), 'lookup failure explained');
  assert.equal((await queue()).length, 4, 'nothing wrong was added');
  assert.equal(await a.textContent('#btn-add-submit'), 'Add', 'button usable again');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('TIDAL songs from an older Jam are matched when they play, or skipped if they have no name', async () => {
  const a = await phone('A', 'Pixel 7', { ytKey: 'test-yt-key' });
  await startJam(a, 'Ana');
  await a.evaluate(async (title) => {
    const { room } = window.__jam;
    await room.addItem({ source: 'tidal', ref: '1' });
    await room.addItem({ source: 'tidal', ref: '2', title });
  }, SONG);
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue[0]?.unplayable || '')).includes('No YouTube version'), 'nameless song skipped');
  await waitFor(async () => (await ytState(a)) === 1 && (await a.evaluate(() => window.__jam.room.queue[1].ytMatch)) === 'TOPICAUDIO1', 'named song matched and playing');
  noErrors(a);
  await closeAll(a);
});

await test('Bad links get a clear message; Android share adds to the Jam', async () => {
  const a = await phone('A', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await a.click('#btn-add');
  await a.fill('#add-input', 'https://open.spotify.com/album/4cOdK2wGLETKBW3PvgPWqT');
  await a.click('#form-add button[type=submit]');
  assert.ok((await a.textContent('#add-error')).includes('Only single Spotify songs'));
  await a.click('#dlg-add [data-close]');
  // share sheet opens the app with ?text=
  await a.goto(`${BASE}?test=1&emu=127.0.0.1:9000&text=${encodeURIComponent('Listen https://youtu.be/aaaaaaaaaaa')}`);
  await a.waitForSelector('#view-room:not([hidden])');
  assert.equal(await a.textContent('#room-code'), code);
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.length)) === 1, 'shared song added');
  noErrors(a);
  await closeAll(a);
});

await test('Newcomer: home and invite explain themselves, help opens everywhere', async () => {
  const a = await phone('A', 'iPhone SE', { ytKey: 'test-yt-key' });
  await a.goto(BASE + Q);
  await a.waitForSelector('#view-home:not([hidden])');
  assert.equal(await a.locator('.steps li').count(), 3);
  await a.click('#view-home [data-help]');
  assert.ok(await a.isVisible('#dlg-help'), 'help opens on the home screen');
  assert.equal(await a.evaluate(() => document.getElementById('dlg-help').scrollTop), 0, 'help opens at its top');
  await a.click('#dlg-help [data-close]');
  const code = await startJam(a, 'Ana');
  await a.click('#view-room [data-help]');
  assert.ok(await a.isVisible('#dlg-help'), 'help opens in the Jam');
  await a.click('#dlg-help [data-close]');
  const b = await phone('B', 'Pixel 7');
  await b.goto(`${BASE}${Q}&r=${code}`);
  await waitFor(async () => (await b.textContent('#name-intro')).includes('same music as everyone'), 'invited person is told what this is');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Newcomer: help does not promise Spotify sign-in when it is not set up', async () => {
  const a = await phone('A', 'iPhone 15');
  await a.route('**/jam/js/config.js', (r) => r.fulfill({ contentType: 'text/javascript', body: "export const CONFIG = { firebase: null, spotifyClientId: '', youtubeApiKey: 'test-yt-key' };" }));
  await a.goto(BASE + Q);
  await a.click('#view-home [data-help]');
  const t = await a.textContent('#help-spotify');
  assert.ok(t.includes('YouTube version') && !t.includes('Premium'), t);
  await closeAll(a);
});

await test('Search: one YouTube search per tap on Search, none while typing, repeats are free', async () => {
  const a = await phone('A', 'Pixel 7', { ytKey: 'test-yt-key' });
  await startJam(a, 'Ana');
  await a.click('#btn-add');
  await a.type('#add-input', 'never gonna', { delay: 120 });
  await sleep(800);
  assert.deepEqual(a.ytData, [], 'typing uses no search');
  assert.equal(await a.textContent('#btn-add-submit'), 'Search');
  await a.click('#btn-add-submit');
  await a.waitForSelector('#results li');
  await a.click('#btn-add-submit');
  await sleep(400);
  assert.equal(a.ytData.length, 1, 'same words searched once');
  await a.fill('#add-input', 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(await a.textContent('#btn-add-submit'), 'Add');
  assert.equal(await a.locator('#results li').count(), 0);
  await a.fill('#add-input', 'nothing');
  await a.click('#btn-add-submit');
  await waitFor(async () => (await a.isVisible('#add-error')) && (await a.textContent('#add-error')).includes('Nothing found'), 'no results explained');
  noErrors(a);
  await closeAll(a);
});

await test('Search used up for the day: explained, links still work, silent Spotify songs refused', async () => {
  const a = await phone('A', 'Pixel 7');
  await a.route('**/jam/js/config.js', (r) => r.fulfill({ contentType: 'text/javascript', body: "export const CONFIG = { firebase: null, spotifyClientId: '', youtubeApiKey: 'used-up-key' };" }));
  await startJam(a, 'Ana');
  await a.click('#btn-add');
  await a.fill('#add-input', 'some song');
  await a.click('#btn-add-submit');
  await waitFor(async () => /used up.*back around \d.*paste a YouTube link/.test(await a.textContent('#add-error')), 'used up explained');
  await a.screenshot({ path: '/tmp/shots/9-used-up.png' });
  await a.fill('#add-input', 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  await a.click('#btn-add-submit');
  await waitFor(async () => (await a.textContent('#add-error')).includes('Spotify songs need a YouTube search'), 'Spotify explained');
  assert.equal(await a.evaluate(() => window.__jam.room.queue.length), 0, 'no silent song added');
  await a.click('#dlg-add [data-close]');
  await addSong(a, 'https://youtu.be/dQw4w9WgXcQ');
  await waitFor(async () => (await a.evaluate(() => window.__yt && window.__yt.getPlayerState())) === 1, 'pasted link plays', 10000);
  noErrors(a);
  await closeAll(a);
});

await test('YouTube blocked on a phone (ad blocker): explained, recovers by itself', async () => {
  const a = await phone('A', 'Pixel 7');
  let block = true;
  await a.route('https://www.youtube.com/iframe_api', (r) => (block ? r.abort() : r.fallback()));
  await startJam(a, 'Ana');
  await addSong(a, 'https://youtu.be/LONGLONGLON');
  await waitFor(async () => (await a.isVisible('#status')) && (await a.textContent('#status-text')).includes('ad blocker'), 'explained');
  block = false;
  await waitFor(async () => (await a.evaluate(() => window.__yt && window.__yt.getPlayerState())) === 1, 'plays once unblocked', 12000);
  await waitFor(async () => !(await a.isVisible('#status')), 'message gone');
  noErrors(a);
  await closeAll(a);
});

await test('No connection when starting: clear message, trying again works', async () => {
  const a = await phone('A', 'iPhone 15');
  let block = true;
  await a.route('http://127.0.0.1:9099/**', (r) => (block ? r.abort() : r.fallback()));
  await a.goto(BASE + Q);
  await a.click('#btn-start');
  await a.fill('#name-input', 'Ana');
  await a.click('#btn-name');
  await waitFor(async () => (await a.textContent('#toast')).includes('Check your internet'), 'plain message', 20000);
  block = false;
  await a.click('#btn-start');
  assert.equal(await a.textContent('#btn-name'), 'Start');
  await a.click('#btn-name');
  await a.waitForSelector('#view-room:not([hidden])');
  await closeAll(a);
});

await test('A Jam can be started while the database still has its old rules, and goes on when the new ones come', async () => {
  // a separate database that starts with the rules from before Jams had an activity entry
  const setRules = async (file) => {
    const put = await fetch('http://127.0.0.1:9000/.settings/rules.json?ns=demo-old-default-rtdb', { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: fs.readFileSync(file) });
    assert.equal(put.status, 200);
  };
  await fetch('http://127.0.0.1:9000/.json?ns=demo-old-default-rtdb', { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
  await setRules('test/old-database.rules.json');
  const useOld = (p) => p.route('**/jam/js/backend.js', async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: (await res.text()).replace('demo-jam-default-rtdb', 'demo-old-default-rtdb') });
  });
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  await useOld(a); await useOld(b);
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(b, 'fake:20000');
  await waitFor(async () => (await expected(a)) > 500, 'plays on A');
  const act = await (await fetch(`http://127.0.0.1:9000/activity.json?ns=demo-old-default-rtdb`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(act, null, 'the old rules really were in force');
  // the new rules are published while the Jam is running: it carries on
  await setRules('database.rules.json');
  await addSong(a, 'fake:30000');
  await waitFor(async () => (await order(b)).length === 2, 'songs can still be added');
  await b.click('#btn-next');
  await waitFor(async () => (await pb(a)).itemId === (await order(a))[1], 'and skipped');
  await a.reload();
  await a.waitForSelector('#view-room:not([hidden])');
  assert.equal(await a.textContent('#room-code'), code, 'the Jam can be opened again');
  await waitFor(() => b.isVisible('#after'), 'the switch appears on every phone');
  await a.click('#btn-leave');
  await a.waitForSelector('#view-home:not([hidden])');
  assert.notEqual(await startJam(a, 'Ana'), code, 'new Jams start under the new rules');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Leaving works without internet, and another Jam can be started afterwards', async () => {
  const a = await phone('A', 'iPhone 15');
  const code = await startJam(a, 'Ana');
  await a.ctx.setOffline(true);
  await a.click('#btn-leave');
  await waitFor(() => a.isVisible('#view-home'), 'home screen right away', 2000);
  await a.ctx.setOffline(false);
  await a.click('#btn-start');
  await a.click('#btn-name');
  await a.waitForSelector('#view-room:not([hidden])', { timeout: 20000 });
  assert.notEqual(await a.textContent('#room-code'), code);
  await addSong(a, 'fake:20000');
  await waitFor(async () => (await expected(a)) > 0, 'plays');
  noErrors(a);
  await closeAll(a);
});

await test('Tapping Add twice adds the song once', async () => {
  const a = await phone('A', 'Pixel 7', { ytKey: 'test-yt-key' });
  await startJam(a, 'Ana');
  await a.click('#btn-add');
  await a.fill('#add-input', 'https://youtu.be/dQw4w9WgXcQ');
  await a.evaluate(() => { const f = document.getElementById('form-add'); f.requestSubmit(); f.requestSubmit(); });
  await waitFor(async () => !(await a.evaluate(() => document.getElementById('dlg-add').open)), 'added');
  await a.click('#btn-add');
  await a.fill('#add-input', 'never gonna');
  await a.click('#btn-add-submit');
  await a.waitForSelector('#results li');
  await a.evaluate(() => { const r = document.querySelector('#results li'); r.click(); r.click(); });
  await sleep(1500);
  assert.equal(await a.evaluate(() => window.__jam.room.queue.length), 2, 'one from the link, one from the search');
  noErrors(a);
  await closeAll(a);
});

await test('Position bar keeps moving after it was dragged back to where it started', async () => {
  const a = await phone('A', 'Pixel 7');
  await startJam(a, 'Ana');
  await addSong(a, 'fake:20000');
  await waitFor(async () => (await expected(a)) > 1000, 'playing');
  // what the browser sends for such a drag: "input" while moving, no "change" on letting go
  await a.evaluate(() => {
    const s = document.getElementById('seek');
    s.value = '900'; s.dispatchEvent(new Event('input'));
    s.dispatchEvent(new PointerEvent('pointerup'));
  });
  await waitFor(async () => Number(await a.inputValue('#seek')) < 600, 'bar follows the song again', 2000);
  noErrors(a);
  await closeAll(a);
});

await test('A song removed while it starts elsewhere: the Jam continues with the one after it', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const s of ['fake:60000', 'fake:60001', 'fake:60002']) await addSong(a, s);
  await waitFor(async () => (await order(b)).length === 3, 'B has the queue');
  const q = await order(a);
  // B's removal and A's "Play now" cross: afterwards the shared state names a song that is gone
  await a.evaluate(async (id) => {
    const { room } = window.__jam;
    const real = room.data.playback;
    await room.playItem(id);
    room.data.playback = real; // removeItem doesn't know yet that this song is playing
    await room.removeItem(id);
  }, q[1]);
  await waitFor(async () => (await pb(b)).itemId === q[2], 'goes on with the next song, not from the top', 8000);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('A person taken off the list by a late disconnect comes back by themselves', async () => {
  const a = await phone('A', 'iPhone 15');
  const code = await startJam(a, 'Ana');
  const url = `http://127.0.0.1:9000/rooms/${code}/members.json?ns=demo-jam-default-rtdb`;
  const members = async () => (await fetch(url, { headers: { Authorization: 'Bearer owner' } })).json();
  await waitFor(members, 'listed');
  await fetch(url, { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
  await waitFor(async () => Object.values((await members()) || {}).some((m) => m.name === 'Ana'), 'listed again', 5000);
  await a.click('#btn-leave');
  await waitFor(async () => !(await members()), 'really gone after leaving', 5000);
  await sleep(1000);
  assert.equal(await members(), null, 'and stays gone');
  noErrors(a);
  await closeAll(a);
});

await test('Messages are shown above an open sheet, and old ones disappear', async () => {
  const a = await phone('A', 'iPhone 15');
  await startJam(a, 'Ana');
  await a.click('#btn-invite');
  await a.click('#btn-copy');
  await waitFor(async () => (await a.textContent('#toast')) === 'Link copied', 'toast');
  const onTop = await a.evaluate(() => {
    const t = document.getElementById('toast');
    const r = t.getBoundingClientRect();
    return t.matches(':popover-open') && r.width > 50 && r.bottom < innerHeight && r.left > 0;
  });
  assert.ok(onTop, 'drawn in the top layer, inside the screen');
  await a.screenshot({ path: '/tmp/shots/10-toast.png' });
  await a.click('#dlg-invite [data-close]');
  await waitFor(async () => !(await a.isVisible('#toast')), 'toast goes away');
  // "Looking for the YouTube version" must not stay once its song is gone
  await a.evaluate(() => { const { engine } = window.__jam; engine.needMatch = () => {}; });
  await a.evaluate(() => window.__jam.room.addItem({ source: 'tidal', ref: '1', title: 'x' }));
  await waitFor(async () => (await a.isVisible('#status')) && (await a.textContent('#status-text')).includes('Looking for'), 'message');
  await a.evaluate(() => { const { room } = window.__jam; return room.removeItem(room.queue[0].id); });
  await waitFor(async () => !(await a.isVisible('#status')), 'message gone');
  noErrors(a);
  await closeAll(a);
});

await test('Songs removed by others during a drag: the dragged song lands where it was dropped', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  for (const s of ['fake:60000', 'fake:60001', 'fake:60002', 'fake:60003', 'fake:60004']) await addSong(a, s);
  await waitFor(async () => (await order(b)).length === 5, 'queue');
  const q = await order(a);
  await a.evaluate(() => document.getElementById('queue').scrollIntoView({ block: 'center' }));
  await sleep(100);
  const h = await a.locator(`#queue li[data-id="${q[4]}"] .handle`).boundingBox();
  const target = await a.locator('#queue li').nth(3).boundingBox();
  const [x, y] = [h.x + h.width / 2, h.y + h.height / 2];
  await a.mouse.move(x, y);
  await a.mouse.down();
  await a.mouse.move(x, y - 12);
  await b.evaluate((id) => window.__jam.room.removeItem(id), q[1]);
  await waitFor(async () => (await order(a)).length === 4, 'removal reached A');
  await a.mouse.move(x, target.y + 6, { steps: 5 });
  await a.mouse.up();
  const want = [q[0], q[2], q[4], q[3]];
  await waitFor(async () => JSON.stringify(await order(b)) === JSON.stringify(want), 'dropped between the right songs');
  await waitFor(async () => JSON.stringify(await shown(a)) === JSON.stringify(want), 'the removed song is not shown any more');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Loading: something is shown at once, and a missing file is explained', async () => {
  const a = await phone('A', 'Pixel 7');
  await a.route('**/jam/js/engine.js', (r) => r.abort());
  await a.goto(BASE + Q);
  await waitFor(async () => (await a.isVisible('#view-loading')) && (await a.textContent('#loading-text')).includes('couldn’t load'), 'explained');
  await closeAll(a);
});

await test('After an update, a phone never mixes old and new files; the app opens offline', async () => {
  // like GitHub Pages: the browser may reuse a file for 10 minutes without asking
  let version = 'one';
  const srv = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const type = { '.js': 'text/javascript' }[path.extname(p)] || 'text/html';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=600' });
    if (p === '/sw.js') return res.end(fs.readFileSync('docs/sw.js'));
    if (p === '/part.js') return res.end(`document.title = '${version}';`);
    return res.end('<!doctype html><script>navigator.serviceWorker.register("sw.js")</script><script src="part.js"></script>');
  });
  await new Promise((r) => srv.listen(8099, '127.0.0.1', r));
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:8099/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 'service worker in charge');
  await page.goto('http://127.0.0.1:8099/?r=ABCDEF');
  assert.equal(await page.title(), 'one');
  version = 'two';
  await page.goto('http://127.0.0.1:8099/?r=ABCDEF');
  assert.equal(await page.title(), 'two', 'the new file right away');
  const kept = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async (k) => (await (await caches.open(k)).keys()).map((r) => r.url)))).flat());
  assert.ok(!kept.some((u) => u.includes('?')), `no Jam codes in the offline store: ${kept}`);
  await new Promise((r) => { srv.close(r); srv.closeAllConnections(); });
  await page.goto('http://127.0.0.1:8099/?r=GHJKLM');
  assert.equal(await page.title(), 'two', 'opens without a connection');
  await context.close();
});

const queueOf = (p) => p.evaluate(() => window.__jam.room.queue);
const recs = async (p) => (await queueOf(p)).filter((q) => q.rec);

await test('After the queue: recommended songs go on, one phone looks them up, added songs come first, the switch stops it for all', async () => {
  const a = await phone('A', 'iPhone 15', { recommend: true });
  const b = await phone('B', 'Pixel 7', { recommend: true });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'fake:200000');
  await waitFor(async () => (await recs(b)).length === 2, 'two songs are kept ready');
  await sleep(2500);
  assert.equal((await recs(a)).length, 2, 'and no more than two');
  assert.equal((await a.evaluate(() => window.__finds)) + (await b.evaluate(() => window.__finds)), 1, 'one lookup by one phone');
  assert.equal(await b.locator('.qitem .rec').count(), 2, 'they are marked');
  // a song someone adds plays before them
  await addSong(b, 'fake:9000');
  const q = await waitFor(async () => { const x = await queueOf(a); return x.length === 4 && x; }, 'added');
  assert.deepEqual(q.map((x) => !!x.rec), [false, false, true, true]);
  await a.click('#btn-next');
  await waitFor(async () => (await pb(b)).itemId === q[1].id, 'the added song');
  // it ends by itself and the recommended one follows without a gap in the plan
  await waitFor(async () => (await pb(b)).itemId === q[2].id, 'the recommended song', 15000);
  await waitFor(async () => (await recs(a)).length === 3, 'the next one is ready again');
  await a.screenshot({ path: '/tmp/shots/after-on.png' });
  // removed, moved and skipped like any other
  const [, r2, r3] = await recs(a);
  await b.evaluate((id) => window.__jam.room.moveTo(id, 0), r3.id);
  await waitFor(async () => (await queueOf(a))[0].id === r3.id, 'moved');
  await b.evaluate((id) => window.__jam.room.removeItem(id), r2.id);
  await waitFor(async () => !(await queueOf(a)).some((x) => x.title === r2.title), 'removed');
  await waitFor(async () => (await a.evaluate(() => window.__jam.room.queue.length)) >= 5, 'replaced by others');
  // switched off on B: waiting ones leave, the playing one goes on, then silence
  await b.click('#btn-after');
  await waitFor(async () => (await a.getAttribute('#btn-after', 'aria-checked')) === 'false', 'A sees it is off');
  const cur = (await pb(a)).itemId;
  await waitFor(async () => (await queueOf(a)).pop().id === cur, 'nothing waits after the playing song', 1000);
  await a.screenshot({ path: '/tmp/shots/after-off.png' });
  await waitFor(async () => (await expected(a)) > 100, 'it has begun'); // Next right before that would count as a double press
  await a.click('#btn-next');
  await waitFor(async () => (await pb(b)).ended === true, 'the queue ends');
  await sleep(3000);
  assert.equal((await pb(b)).ended, true, 'and stays ended');
  // switched on again: goes on right away
  await a.click('#btn-after');
  await waitFor(async () => { const x = await pb(b); return x.playing && !x.ended; }, 'music again', 12000);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('After the queue: phones that try at the same moment add one song and start it once', async () => {
  const ps = await Promise.all(['iPhone 15', 'Pixel 7', 'iPhone SE'].map((d, i) => phone('ABC'[i], d, { recommend: true })));
  const [a, b, c] = ps;
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await joinJam(c, code, 'Cleo');
  // without waiting for turns, and nothing prepared: the worst case
  for (const p of ps) await p.evaluate(() => { window.__jam.autoplay.myUid = () => ''; window.__findDelay = 1500; });
  await addSong(a, 'fake:4000');
  const first = await waitFor(async () => (await pb(c))?.itemId, 'plays');
  await waitFor(async () => (await recs(c)).length >= 1, 'a song came');
  await waitFor(async () => (await pb(c)).itemId !== first && (await expected(c)) > 300, 'and plays', 12000);
  await sleep(2500);
  for (const p of ps) {
    const q = await queueOf(p);
    assert.equal(q.filter((x) => x.rec).length, 3, 'the playing one and two waiting');
    assert.equal((await pb(p)).itemId, q[1].id, 'no song was skipped');
    assert.equal(new Set(q.map((x) => x.order)).size, q.length);
  }
  noErrors(...ps);
  await closeAll(...ps);
});

await test('After the queue: another phone steps in for a locked one; a late song still starts', async () => {
  const a = await phone('A', 'iPhone 15', { recommend: true });
  const b = await phone('B', 'Pixel 7', { recommend: true });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await waitFor(async () => (await a.textContent('#member-count')) === '2', 'both listed');
  const uids = await Promise.all([a, b].map((p) => p.evaluate(() => window.__jam.autoplay.myUid())));
  const firstPhone = uids[0] < uids[1] ? a : b;
  await firstPhone.evaluate(() => { window.__findNever = true; });
  await addSong(a, 'fake:3000');
  await waitFor(async () => (await pb(a))?.ended === true, 'the song ends before anything was found', 10000);
  await waitFor(async () => { const x = await pb(a); return x.playing && !x.ended; }, 'the other phone found one', 25000);
  assert.equal((await recs(a))[0].id, (await pb(b)).itemId);
  noErrors(a, b);
  await closeAll(a, b);
});

await test('After the queue: problems are explained, an old Jam stays silent when opened, forgotten Jams rest', async () => {
  const a = await phone('A', 'iPhone 15', { recommend: true });
  const code = await startJam(a, 'Ana');
  await a.evaluate(() => { window.__findProblem = 'searches'; });
  await addSong(a, 'fake:3000');
  await waitFor(async () => /today .*goes on around/.test(await a.textContent('#after-text')), 'used up is explained');
  await a.screenshot({ path: '/tmp/shots/after-used-up.png' });
  await waitFor(async () => (await pb(a)).ended === true, 'ended', 10000);
  // opened again later: nobody was listening, so nothing starts by itself
  await a.reload();
  await a.waitForSelector('#view-room:not([hidden])');
  await sleep(5000);
  assert.equal((await pb(a)).ended, true, 'stays silent');
  assert.equal(await a.evaluate(() => window.__finds), 0);
  // after many recommended songs in a row Jam asks
  await a.evaluate(async () => {
    const { room } = window.__jam;
    for (let i = 0; i < 40; i++) await room.addRecommended({ source: 'fake', ref: `fake:${20000 + i}`, title: `T${i}` }, room.queue[room.queue.length - 1].id);
    await room.playItem(room.queue[room.queue.length - 1].id);
  });
  await a.waitForSelector('#btn-keep:not([hidden])');
  assert.equal(await a.evaluate(() => window.__finds), 0, 'no lookups for a Jam nobody listens to');
  await a.click('#btn-keep');
  await waitFor(async () => (await recs(a)).length === 42, 'goes on after a tap');
  assert.equal(await a.isVisible('#btn-keep'), false);
  noErrors(a);
  await closeAll(a);
});

await test('After the queue: with the database rules from before, everything else works and the switch stays hidden', async () => {
  const url = 'http://127.0.0.1:9000/.settings/rules.json?ns=demo-before-default-rtdb';
  const put = (rules) => fetch(url, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: JSON.stringify(rules) });
  const current = JSON.parse(fs.readFileSync('database.rules.json', 'utf8'));
  const before = structuredClone(current);
  delete before.rules.rooms.$code.settings;
  delete before.rules.rooms.$code.queue.$item.rec;
  assert.equal((await put(before)).status, 200);
  const a = await phone('A', 'iPhone 15', { recommend: true });
  await a.route('**/jam/js/backend.js', async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: (await res.text()).replace('demo-jam-default-rtdb', 'demo-before-default-rtdb') });
  });
  await startJam(a, 'Ana');
  await addSong(a, 'fake:3000');
  await waitFor(async () => (await pb(a))?.ended === true, 'the queue ends as before', 10000);
  await sleep(2500);
  assert.equal(await a.isVisible('#after'), false);
  assert.deepEqual(await a.evaluate(() => [window.__finds, window.__jam.room.queue.length]), [0, 1]);
  // the new rules arrive: the switch is there the next time someone opens the Jam
  assert.equal((await put(current)).status, 200);
  await a.reload();
  await a.waitForSelector('#after:not([hidden])');
  noErrors(a);
  await closeAll(a);
});

const loopBtn = (p, n) => p.locator('#queue li').nth(n).locator('.loop');
const loopIs = (p, n, state) => waitFor(async () => (await loopBtn(p, n).getAttribute('data-loop')) === state, `${p.label}: loop of song ${n + 1} is ${state}`);

await test('Loop: shared by every phone; once repeats exactly once, forever until Next', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const c = await phone('C', 'iPhone SE');
  const all = [a, b, c];
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await joinJam(c, code, 'Cleo');
  await addSong(a, 'fake:6000');
  await addSong(a, 'fake:5000');
  await addSong(a, 'fake:60000');
  await waitFor(async () => (await order(c)).length === 3, 'queue');
  const [s1, s2, s3] = await order(a);
  // every playback change as phone C sees it
  await c.evaluate(() => { window.__log = []; window.__jam.room.subscribe((d, k) => { if (k === 'playback') window.__log.push({ ...d.playback }); }); });
  const before = await pb(a);
  await loopBtn(a, 0).tap();
  for (const p of all) await loopIs(p, 0, 'once');
  assert.ok(!(await a.isVisible('#dlg-item')), 'the song menu stays closed');
  assert.deepEqual([(await pb(b)).rev, (await pb(b)).at], [before.rev, before.at], 'the music is not touched');
  await loopBtn(b, 1).tap();
  await loopIs(c, 1, 'once');
  await loopBtn(c, 1).tap();
  for (const p of all) await loopIs(p, 1, 'forever');
  // song 1 plays exactly twice, the button is off during the extra time
  await waitFor(async () => (await pb(a)).round === 1, 'song 1 repeats', 15000);
  for (const p of all) await loopIs(p, 0, 'off');
  await waitFor(async () => (await expected(a)) > 1000, 'the repeat plays');
  const o = await offsets(all);
  assert.ok(o.every((x) => Math.abs(x) <= 400), `together after the repeat: ${o}`);
  // song 2 repeats until someone presses Next
  await waitFor(async () => { const x = await pb(a); return x.itemId === s2 && x.round === 2; }, 'song 2 repeats twice', 30000);
  await loopIs(a, 1, 'forever');
  const starts = await c.evaluate(() => [...new Map(window.__log.filter((x) => x.playing).map((x) => [x.rev, `${x.itemId}:${x.round || 0}`])).values()]);
  assert.deepEqual(starts, [`${s1}:0`, `${s1}:1`, `${s2}:0`, `${s2}:1`, `${s2}:2`], 'one restart per end, although three phones report it');
  await b.click('#btn-next'); // during the countdown of the repeat
  await waitFor(async () => (await pb(c)).itemId === s3, 'Next leaves a looping song');
  for (const p of all) await loopIs(p, 1, 'off');
  // three taps lead back to off
  for (const s of ['once', 'forever', 'off']) { await loopBtn(a, 2).tap(); await loopIs(c, 2, s); }
  // removing the looping song that plays
  await a.evaluate((id) => window.__jam.room.playItem(id), s2);
  await waitFor(async () => (await pb(a)).itemId === s2, 'song 2 again');
  await loopBtn(a, 1).tap();
  await loopIs(b, 1, 'once');
  await b.evaluate((id) => window.__jam.room.removeItem(id), s2);
  await waitFor(async () => (await pb(a)).itemId === s3, 'the Jam goes on');
  assert.equal((await pb(a)).loops, undefined, 'nothing left behind');
  noErrors(...all);
  await closeAll(...all);
});

await test('Loop: YouTube and TIDAL songs repeat in the player, last song too', async () => {
  const a = await phone('A', 'iPhone 15', { ytKey: 'test-yt-key' });
  const b = await phone('B', 'Pixel 7', { ytKey: 'test-yt-key', ytSlow: true });
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  const real = (p) => p.evaluate(() => (window.__yt.getPlayerState() === 1 ? window.__yt._now() * 1000 : null));
  const together = async (what) => {
    await waitFor(async () => (await expected(a)) > 4000, `${what} plays`, 15000);
    const o = await offsets([a, b], real);
    console.log(`   ${what}: ${o} ms`);
    assert.ok(o.every((x) => Math.abs(x) <= 400), `${what}: ${o}`);
  };
  await addSong(a, 'https://youtu.be/aaaaaaaaaaa'); // 12 s, the only song
  await loopBtn(a, 0).tap();
  await waitFor(async () => (await pb(b)).round === 1, 'YouTube song repeats', 25000);
  await together('YouTube repeat');
  await waitFor(async () => (await pb(b)).ended === true, 'then the queue ends', 20000);
  await addSong(a, 'https://tidal.com/browse/track/77646169', { tidalTitle: SONG });
  await loopBtn(b, 1).tap();
  await loopIs(a, 1, 'once');
  await a.evaluate(() => window.__jam.room.seekTo(26000));
  await waitFor(async () => (await pb(b)).round === 1, 'TIDAL song repeats', 15000);
  await together('TIDAL repeat');
  noErrors(a, b);
  await closeAll(a, b);
});

await test('Loop: the Spotify app is handed the repeats, so they also play while the screen is locked', async () => {
  const a = await phone('A', 'iPhone 15');
  const code = await startJam(a, 'Ana');
  await a.click('#btn-spotify');
  await a.waitForSelector('#view-room:not([hidden])');
  const S1 = 'SHORT1aaaaaaaaaaaaaaaa';
  const S2 = 'SHORT2bbbbbbbbbbbbbbbb';
  await addSong(a, 'fake:60000');
  await addSong(a, `spotify:track:${S1}`);
  await addSong(a, `spotify:track:${S2}`);
  await loopBtn(a, 1).tap();
  await loopIs(a, 1, 'once');
  await a.click('#btn-next');
  await waitFor(() => a.sp.player.playing && a.sp.player.trackId === S1, 'Spotify plays', 10000);
  assert.deepEqual(a.sp.player.uris, [S1, S1, S2]);
  // awake: the repeat is one repeat, lined up with the shared timeline
  await waitFor(async () => (await pb(a)).round === 1, 'repeats', 15000);
  await sleep(5000);
  const off = Math.round(a.sp.pos() - (await expected(a)));
  assert.ok(a.sp.player.trackId === S1 && Math.abs(off) < 500, `in sync: ${off} ms`);
  // locked during the repeat
  const [ctx, sp] = [a.ctx, a.sp];
  await a.close();
  await sleep(7000);
  sp.normalize();
  assert.equal(sp.player.trackId, S2, 'then Spotify goes on by itself');
  const a2 = await ctx.newPage();
  await a2.goto(`${BASE}${Q}&r=${code}`);
  await a2.waitForSelector('#view-room:not([hidden])');
  const ids = await order(a2);
  await waitFor(async () => (await pb(a2)).itemId === ids[2], 'Jam catches up');
  await ctx.close();
});

await test('Loop button and drag handle are easy to tap on a small phone', async () => {
  const a = await phone('A', 'iPhone SE');
  await a.setViewportSize({ width: 320, height: 568 });
  await startJam(a, 'Ana');
  await a.evaluate(() => window.__jam.room.addItem({ source: 'fake', ref: 'fake:90000', title: 'A song with a rather long title', artist: 'Some Artist' }));
  await a.evaluate(() => window.__jam.room.addItem({ source: 'fake', ref: 'fake:91000', title: 'Another song with a long title', artist: 'Some Artist' }));
  await waitFor(async () => (await order(a)).length === 2, 'queue');
  for (const n of [0, 1]) {
    const li = a.locator('#queue li').nth(n);
    const [row, text, loop, handle] = await Promise.all([li, li.locator('.qtext'), li.locator('.loop'), li.locator('.handle')].map((x) => x.boundingBox()));
    for (const r of [loop, handle]) assert.ok(r.width >= 44 && r.height >= 44, JSON.stringify(r));
    assert.ok(loop.x + loop.width <= handle.x, 'they do not overlap');
    assert.ok(text.x + text.width <= loop.x + 0.5 && handle.x + handle.width <= 320, 'nothing sticks out');
    assert.ok(text.width >= 90, `room for the title: ${text.width}`);
    assert.ok(row.width <= 320);
  }
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= 320), 'no sideways scrolling');
  noErrors(a);
  await closeAll(a);
});

await test('Loop before the new rules are published: explained, everything else works', async () => {
  const rules = JSON.parse(fs.readFileSync('database.rules.json'));
  const old = rules.rules.rooms.$code.playback;
  delete old.loops; delete old.round;
  const setRules = async (body) => {
    const put = await fetch('http://127.0.0.1:9000/.settings/rules.json?ns=demo-noloop-default-rtdb', { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body });
    assert.equal(put.status, 200);
  };
  await setRules(JSON.stringify(rules));
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  for (const p of [a, b]) {
    await p.route('**/jam/js/backend.js', async (r) => {
      const res = await r.fetch();
      await r.fulfill({ response: res, body: (await res.text()).replace('demo-jam-default-rtdb', 'demo-noloop-default-rtdb') });
    });
  }
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'fake:6000');
  await addSong(a, 'fake:60000');
  await waitFor(async () => (await order(b)).length === 2, 'queue');
  await loopBtn(a, 0).tap();
  await waitFor(async () => /publish its new database rules/.test(await a.textContent('#toast')), 'explained');
  await loopIs(a, 0, 'off');
  const [, second] = await order(a);
  await waitFor(async () => (await pb(b)).itemId === second, 'the queue goes on by itself', 15000);
  await b.click('#btn-play');
  await waitFor(async () => (await pb(a)).playing === false, 'pause works');
  // published while the Jam is open: works at once, without reloading
  await setRules(fs.readFileSync('database.rules.json'));
  await loopBtn(a, 1).tap();
  await loopIs(b, 1, 'once');
  await closeAll(a, b);
});

await test('After the queue: finds official videos of similar songs without any YouTube search', async () => {
  const a = await phone('A', 'iPhone 15', { ytKey: 'test-yt-key' });
  await a.ctx.addInitScript(() => { window.__findSongs = null; }); // the real thing, with stand-ins for the services
  const asked = [];
  const cors = { 'Access-Control-Allow-Origin': '*' };
  const json = (r, body) => r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
  const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
  const SIMILAR = [['Wham!', 'Last Christmas', 90], ['Rick Astley', 'Together Forever', 80], ['a-ha', 'Take On Me (Live)', 70], ['a-ha', 'Take On Me', 60], ['Toto', 'Africa', 50]];
  await a.ctx.route('https://labs.api.listenbrainz.org/**', (r) => {
    const u = new URL(r.request().url());
    asked.push(decodeURIComponent(u.search));
    if (u.pathname.startsWith('/recording-search')) return json(r, [{ recording_name: 'Never Gonna Give You Up', artist_credit_name: 'Rick Astley', recording_mbid: id(0) }, { recording_name: 'Never Gonna Give You Up (Karaoke)', artist_credit_name: 'KPH', recording_mbid: id(9) }]);
    assert.deepEqual(u.searchParams.getAll('recording_mbids'), [id(0)], 'only the right recording');
    return json(r, SIMILAR.map(([artist_credit_name, recording_name, score], i) => ({ artist_credit_name, recording_name, score, recording_mbid: id(i + 1), reference_mbid: id(0) })));
  });
  await a.ctx.route('https://api.listenbrainz.org/**', (r) => {
    if (r.request().url().includes('lb-radio')) return json(r, {});
    return json(r, Object.fromEntries(SIMILAR.map(([name, title], i) => [id(i + 1), { recording: { name: title, length: 225000 }, artist: { name, artists: [{ name, artist_mbid: id(i + 1), rels: name === 'Toto' ? {} : { youtube: `https://www.youtube.com/channel/UC${String(i + 1).repeat(22)}` } }] } }])));
  });
  const V = {
    aaaaaaaaaaa: ['a-ha', 'a-ha - Take On Me (Official Video) [4K]', 'PT3M45S', 4], liveliveliv: ['a-ha', 'a-ha - Take On Me (Live 2020)', 'PT3M45S', 4],
    bbbbbbbbbbb: ['Toto', 'Toto - Africa (Official HD Video)', 'PT4M35S', 5], teaserrrrrr: ['Wham!', 'Wham! - Last Christmas (Teaser)', 'PT20S', 1],
  };
  const calls = [];
  await a.ctx.route('https://www.googleapis.com/youtube/v3/**', (r) => {
    const u = new URL(r.request().url());
    const what = u.pathname.split('/').pop();
    calls.push(what);
    if (what === 'channels') return json(r, { items: u.searchParams.get('forHandle') === 'toto' ? [{ id: `UC${'5'.repeat(22)}`, snippet: { title: 'TOTO' }, statistics: { subscriberCount: '900000' } }] : [] });
    if (what === 'playlistItems') {
      const n = Number(u.searchParams.get('playlistId')[2]);
      return json(r, { items: Object.entries(V).filter(([, v]) => v[3] === n).map(([videoId, v]) => ({ snippet: { title: v[1], channelTitle: v[0], resourceId: { videoId } } })) });
    }
    if (what === 'videos') return json(r, { items: u.searchParams.get('id').split(',').filter((x) => V[x]).map((x) => ({ id: x, snippet: { title: V[x][1], channelTitle: V[x][0], description: '' }, contentDetails: { duration: V[x][2] }, status: { embeddable: true }, statistics: { viewCount: '5' } })) });
    return json(r, { items: [] });
  });
  await startJam(a, 'Ana');
  await a.evaluate(() => window.__jam.room.addItem({ source: 'youtube', ref: 'LONGLONGLON', title: 'Rick Astley - Never Gonna Give You Up (Official Video)', artist: 'Rick Astley', durationMs: 120000 }));
  await waitFor(async () => (await recs(a)).length === 2, 'two songs', 15000);
  assert.deepEqual((await recs(a)).map((q) => `${q.artist}: ${q.title} ${q.ref}`).sort(), ['Toto: Africa bbbbbbbbbbb', 'a-ha: Take On Me aaaaaaaaaaa']);
  assert.ok(!calls.includes('search'), 'none of the few searches was used');
  assert.ok(!asked.join().includes('Ana'), 'no names of people are sent');
  await a.screenshot({ path: '/tmp/shots/after-real.png' });
  noErrors(a);
  await closeAll(a);
});

await test('Song change by itself: next to no silence, together, and nobody jumps', async () => {
  const a = await phone('A', 'iPhone 15');
  const b = await phone('B', 'Pixel 7');
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'https://youtu.be/aaaaaaaaaaa'); // 12 s
  await addSong(b, 'https://youtu.be/LONGLONGLON');
  await waitFor(async () => (await expected(a)) > 6000 && (await expected(b)) > 6000, 'first song well under way', 15000);
  // B loses its connection before the change, like a phone that hears nothing while locked
  await b.ctx.setOffline(true);
  for (const p of [a, b]) {
    await p.evaluate(() => {
      const w = window.__watch = { longest: 0, since: null, seeks: null };
      setInterval(() => {
        const y = window.__yt; const t = performance.now();
        if (y.getPlayerState() === 1) w.since = null;
        else { w.since ??= t; w.longest = Math.max(w.longest, t - w.since); }
        if (w.seeks === null && y.videoId === 'LONGLONGLON') w.seeks = y.seeks || 0;
      }, 10);
    });
  }
  await sleep(12000);
  await b.ctx.setOffline(false);
  await sleep(4000);
  const seen = await Promise.all([a, b].map((p) => p.evaluate(() => {
    const { room, serverNow } = window.__jam; const x = room.data.playback;
    return { vid: window.__yt.videoId, silence: Math.round(window.__watch.longest), seeks: (window.__yt.seeks || 0) - window.__watch.seeks,
      off: Math.round(window.__yt._now() * 1000 - (x.positionMs + serverNow() - x.at)) };
  })));
  console.log(`   ${JSON.stringify(seen)}`);
  for (const x of seen) {
    assert.equal(x.vid, 'LONGLONGLON');
    assert.ok(x.silence < 500, `silence of ${x.silence} ms`);
    assert.equal(x.seeks, 0, 'no jump, also not when the connection came back');
    assert.ok(Math.abs(x.off) < 200, `off by ${x.off} ms`);
  }
  noErrors(a);
  await closeAll(a, b);
});

await test('After the queue and loop: a repeat and a recommended song start together, without a gap, also on a phone without connection', async () => {
  const a = await phone('A', 'iPhone 15', { recommend: true });
  const b = await phone('B', 'Pixel 7', { recommend: true });
  for (const p of [a, b]) {
    await p.ctx.addInitScript(() => {
      window.__findSongs = async () => ({ songs: [{ source: 'youtube', ref: 'LONGLONGLON', title: 'Tip', artist: 'Band', durationMs: 120000 }] });
    });
  }
  const code = await startJam(a, 'Ana');
  await joinJam(b, code, 'Ben');
  await addSong(a, 'https://youtu.be/aaaaaaaaaaa'); // 12 s, the only song
  await a.evaluate(() => { const { room } = window.__jam; return room.setLoop(room.queue[0].id, 'once'); });
  await waitFor(async () => (await recs(b)).length === 1 && (await expected(a)) > 5000 && (await expected(b)) > 5000, 'recommended song waits', 15000);
  await b.ctx.setOffline(true); // hears nothing of either change, like a locked phone
  for (const p of [a, b]) {
    await p.evaluate(() => {
      const y = window.__yt;
      const w = window.__watch = { longest: 0, since: null, seeks: y.seeks || 0, log: [] };
      setInterval(() => {
        const { room, serverNow } = window.__jam; const x = room.data.playback; const t = performance.now();
        if (y.getPlayerState() === 1) w.since = null; else { w.since ??= t; w.longest = Math.max(w.longest, t - w.since); }
        const pos = serverNow() - x.at + x.positionMs;
        const key = `${y.videoId}:${x.round || 0}`;
        if (pos > 3000 && pos < 4000 && !w.log.some((l) => l.key === key)) w.log.push({ key, off: Math.round(y._now() * 1000 - pos) });
      }, 10);
    });
  }
  await sleep(24000);
  await b.ctx.setOffline(false);
  await sleep(4000);
  const seen = await Promise.all([a, b].map((p) => p.evaluate(() => ({ ...window.__watch, jumps: (window.__yt.seeks || 0) - window.__watch.seeks, speeds: window.__yt.calls.filter((c) => c.startsWith('rate')) }))));
  for (const x of seen) {
    console.log(`   silence ${Math.round(x.longest)} ms, ${JSON.stringify(x.log)}, jumps ${x.jumps}`);
    assert.deepEqual(x.log.map((l) => l.key), ['aaaaaaaaaaa:1', 'LONGLONGLON:0']);
    assert.ok(x.log.every((l) => Math.abs(l.off) < 200) && x.longest < 500);
    assert.deepEqual([x.jumps, x.speeds], [0, []]);
  }
  assert.deepEqual([(await pb(a)).itemId, (await pb(b)).itemId], Array(2).fill((await recs(a))[0].id));
  noErrors(a);
  await closeAll(a, b);
});

await test('Screenshots of every screen (visual check)', async () => {
  const a = await phone('A', 'iPhone 15', { ytKey: 'test-yt-key' });
  await a.goto(BASE + Q);
  await a.waitForSelector('#view-home:not([hidden])');
  await a.screenshot({ path: '/tmp/shots/1-home.png' });
  await a.click('#btn-start');
  await a.fill('#name-input', 'Ana');
  await a.screenshot({ path: '/tmp/shots/2-name.png' });
  await a.click('#btn-name');
  await a.waitForSelector('#view-room:not([hidden])');
  await a.screenshot({ path: '/tmp/shots/3-room-empty.png' });
  await a.click('#btn-invite');
  await sleep(300);
  await a.screenshot({ path: '/tmp/shots/4-invite.png' });
  await a.click('#dlg-invite [data-close]');
  await addSong(a, 'https://youtu.be/dQw4w9WgXcQ');
  await addSong(a, 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  await addSong(a, 'https://tidal.com/browse/track/77646169', { tidalTitle: SONG });
  await sleep(4000);
  await a.screenshot({ path: '/tmp/shots/5-room-playing.png' });
  await a.click('#btn-add');
  await a.screenshot({ path: '/tmp/shots/6-add.png' });
  await a.fill('#add-input', 'https://tidal.com/browse/track/444');
  await a.screenshot({ path: '/tmp/shots/6b-add-tidal.png' });
  await a.click('#dlg-add [data-close]');
  await a.click('#queue li >> nth=1');
  await sleep(300);
  await a.screenshot({ path: '/tmp/shots/7-item.png' });
  await a.click('#dlg-item [data-close]');
  await a.evaluate(() => window.__jam.room.next());
  await sleep(1500);
  await a.screenshot({ path: '/tmp/shots/8-spotify-connect.png' });
  await a.evaluate(() => window.__jam.room.next());
  await sleep(3500);
  await a.screenshot({ path: '/tmp/shots/9-tidal.png' });
  noErrors(a);
  await closeAll(a);
});

await browser.close();
console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
