// Unit tests for choosing recommended songs and checking their YouTube uploads.
import assert from 'node:assert/strict';
import * as R from '../docs/js/recommend.js';
import { songOf, officialUpload, unwantedVersion, titleKey, artistNames } from '../docs/js/match.js';

const q = (...ids) => ids.map((x, i) => ({ id: x.replace('*', ''), order: i, rec: x.startsWith('*') || undefined, title: x, addedAt: 100 + i }));

// when a song is needed
assert.equal(R.songsMissing(q('a', 'b'), 'a'), 0, 'a song people added is waiting');
assert.equal(R.songsMissing(q('a', 'b'), 'b'), 2);
assert.equal(R.songsMissing(q('a', '*r'), 'a'), 1);
assert.equal(R.songsMissing(q('a', '*r', '*s'), 'a'), 0);
assert.equal(R.songsMissing(q('a', '*r', 'b'), 'a'), 0);
assert.equal(R.songsMissing(q('a'), 'gone'), 0);
assert.equal(R.songsMissing([{ id: 'a' }, { id: 'b', unplayable: 'x' }], 'a'), 2, 'a song that can’t play doesn’t count');

// added songs go before the waiting recommended ones, but after the playing one
assert.equal(R.indexForAdded(q('a', 'b', '*r', '*s'), 'a'), 2);
assert.equal(R.indexForAdded(q('a', '*r', '*s'), 'r'), 2);
assert.equal(R.indexForAdded(q('a', 'b'), 'a'), 2);
assert.equal(R.indexForAdded([], null), 0);

assert.equal(R.inARow(q('a', '*r', '*s')), 2);
assert.equal(R.inARow(q('*r', 'a', '*s')), 1);
assert.equal(R.inARow(q('a', '*r', '*s'), 101), 1, 'counted again from the last tap');

assert.equal(R.keyAfter('x'), R.keyAfter('x'));
const keys = new Set(Array.from({ length: 20000 }, (_, i) => R.keyAfter(`-Oabc${i}`)));
assert.equal(keys.size, 20000);
assert.match([...keys][0], /^rec[a-z0-9]{2,20}$/);

// titles of videos → songs
const song = (title, artist, source = 'youtube') => { const { title: t, artist: a } = songOf({ title, artist, source }); return [t, a]; };
assert.deepEqual(song('Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)', 'Rick Astley'), ['Never Gonna Give You Up', 'Rick Astley']);
assert.deepEqual(song('Virtual Insanity', 'Jamiroquai - Topic'), ['Virtual Insanity', 'Jamiroquai']);
assert.deepEqual(song('Get Lucky – Daft Punk', undefined, 'tidal'), ['Get Lucky', 'Daft Punk']);
assert.deepEqual(song('Jamiroquai - Little L (Official Video)', 'JamiroquaiVEVO'), ['Little L', 'Jamiroquai']);
assert.deepEqual(song('Heroes - 2017 Remaster', 'David Bowie', 'spotify'), ['Heroes - 2017 Remaster', 'David Bowie']);
assert.deepEqual(song("BTS (방탄소년단) 'Dynamite' Official MV", 'HYBE LABELS'), ['Dynamite', 'BTS']);
assert.deepEqual(song('Metallica: Nothing Else Matters (Official Music Video)', 'Metallica'), ['Nothing Else Matters', 'Metallica']);
assert.deepEqual(song("Guns N' Roses - Sweet Child O' Mine (Official Music Video)", 'Guns N Roses'), ["Sweet Child O' Mine", "Guns N' Roses"]);
assert.deepEqual(song("Don't Stop Me Now", 'Queen - Topic'), ["Don't Stop Me Now", 'Queen']);

// versions nobody asked for
for (const t of ['Hello (Live)', 'Hello - Radio Edit', 'Hello (Kygo Remix)', 'Hello [Karaoke Version]', 'Hello - Live at Wembley']) assert.ok(unwantedVersion(t), t);
for (const t of ['Live Forever', 'Hello', 'Hello (feat. Mix Master)', 'Hello - 2011 Remaster', 'Take On Me', 'Clean']) assert.ok(!unwantedVersion(t), t);
assert.equal(titleKey('Hello (Live)'), titleKey('HELLO'));
assert.deepEqual(artistNames('Daft Punk feat. Pharrell Williams & Nile Rodgers').slice(1), ['daft punk', 'pharrell williams', 'nile rodgers']);

// the Jam as a whole: a song that two lists suggest beats the first of one list
const s = (title, artist, score = 1) => ({ title, artist, score });
const mid = () => 0.5;
const ranked = R.rankSongs([
  { weight: 1, songs: [s('Only A', 'X'), s('Both', 'Y'), s('Played', 'Z'), s('Both (Live)', 'Y')] },
  { weight: 0.85, songs: [s('Only B', 'W'), s('Both', 'Y')] },
], { avoid: [{ title: 'Played' }], random: mid });
assert.deepEqual(ranked.map((x) => x.title), ['Both', 'Only A', 'Only B']);

// the same artist only after a few others
const spread = R.spreadArtists([s('1', 'A'), s('2', 'A'), s('3', 'B'), s('4', 'C'), s('5', 'D'), s('6', 'E feat. F')], ['B'], 3);
assert.deepEqual(spread.map((x) => x.title), ['1', '4', '5', '3', '2', '6']);
assert.deepEqual(R.spreadArtists([s('1', 'A')], ['A']), []);

// seeds: what people chose, newest first; recommended songs only if nothing else is left
const played = [{ id: '1', title: 'One', artist: 'A' }, { id: '2', title: 'Two', artist: 'B' }, { id: '3', title: 'Rec', artist: 'C', rec: true }];
assert.deepEqual(R.pickSeeds(played).map((x) => x.title), ['Two', 'One']);
assert.deepEqual(R.pickSeeds(played.slice(2)).map((x) => x.title), ['Rec']);

// uploads
const v = (title, channel, sec = 235, description = '') => ({ id: 'x', title, channel, durationMs: sec * 1000, description });
const vi = { title: 'Virtual Insanity', artist: 'Jamiroquai' };
assert.notEqual(officialUpload(vi, v('Jamiroquai - Virtual Insanity (Official Video)', 'JamiroquaiVEVO')), null);
assert.equal(officialUpload(vi, v('Jamiroquai - Virtual Insanity (Live in Verona)', 'JamiroquaiVEVO')), null);
assert.equal(officialUpload(vi, v('Jamiroquai - Virtual Insanity (Official Video)', 'Some Fan')), null);
assert.equal(officialUpload(vi, v('Jamiroquai - Virtual Insanity (Official Video)', 'JamiroquaiVEVO', 20)), null, 'a teaser');
assert.equal(officialUpload({ ...vi, durationMs: 100000 }, v('Jamiroquai - Virtual Insanity (Official Video)', 'JamiroquaiVEVO')), null, 'another length');
assert.notEqual(officialUpload(vi, v('Virtual Insanity', 'Jamiroquai - Topic', 340, 'Provided to YouTube by Sony\n\nVirtual Insanity · Jamiroquai\n\nTravelling Without Moving')), null);
assert.equal(officialUpload(vi, v('Virtual Insanity (Karaoke Version)', 'KPH - Topic', 340, 'Provided to YouTube by X\n\nVirtual Insanity (Karaoke Version) · KPH\n\nHits')), null);
assert.notEqual(officialUpload({ title: 'Take On Me', artist: 'a-ha' }, v('a-ha - Take On Me (Official Video) [4K]', 'a-ha')), null, 'a title with a word like "take"');
console.log('recommend: all tests passed');
