// The cases marked "real" were copied from TIDAL and YouTube on 26 December 2026.
import assert from 'node:assert/strict';
import { sameRecording, pickSameRecording, labelDelivery, blockedIn } from '../docs/js/match.js';

const song = (title, version, artists, album, sec) => ({ title, version, artists, album, durationMs: sec * 1000, country: 'CH' });
const label = (line, album, sec, extra = {}) => ({ id: line, title: line.split(' · ')[0], channel: 'X - Topic', durationMs: sec * 1000, embeddable: true, description: `Provided to YouTube by Label\n\n${line}\n\n${album}\n\n℗ Label`, ...extra });
const upload = (title, channel, sec) => ({ id: title, title, channel, durationMs: sec * 1000, embeddable: true, description: '' });
const yes = (s, v, code) => assert.notEqual(sameRecording(s, v, code), null, `should match: ${s.title} ${s.version} / ${v.title}`);
const no = (s, v, code) => assert.equal(sameRecording(s, v, code), null, `must not match: ${s.title} ${s.version} / ${v.title}`);

assert.deepEqual(labelDelivery('Provided to YouTube by L\n\nA · B · C\n\nD\n'), { title: 'A', artists: ['B', 'C'], album: 'D' });
assert.equal(labelDelivery('Provided by me'), null);

// real: remaster notes, guests, special characters
yes(song('Bohemian Rhapsody', 'Remastered 2011', ['Queen'], 'A Night At The Opera (Deluxe Remastered Version)', 354), label('Bohemian Rhapsody · Queen', 'A Night At The Opera', 355));
yes(song('Get Lucky', 'Radio Edit', ['Daft Punk', 'Pharrell Williams'], 'Get Lucky', 248), label('Get Lucky (Radio Edit - feat. Pharrell Williams and Nile Rodgers) · Daft Punk · Pharrell Williams', 'Get Lucky', 249));
yes(song('This Love (Taylor’s Version)', '', ['Taylor Swift'], 'This Love (Taylor’s Version)', 250), label("This Love (Taylor's Version) · Taylor Swift", 'This Love', 251));
yes(song('One Kiss', 'Oliver Heldens Remix', ['Calvin Harris', 'Dua Lipa'], 'One Kiss (Remixes)', 281), label('One Kiss (Oliver Heldens Remix) · Calvin Harris · Dua Lipa', 'One Kiss (Remixes)', 282));
yes(song('Bohemian Rhapsody / Radio Ga Ga (Live at Wembley Stadium, 13th July 1985)', '', ['Queen'], 'Queen at Live Aid (Live at Wembley Stadium, 13th July 1985)', 390), label('Bohemian Rhapsody / Radio Ga Ga (Live at Live Aid, Wembley Stadium, 13th July 1985) · Queen', 'Live Aid', 391));
// other versions, even with the same length or found by recording code
const studio = song('Song', '', ['Band'], 'Album', 200);
for (const v of ['Live', 'Some DJ Remix', 'Acoustic', 'Radio Edit', 'Sped Up', 'Slowed', 'Instrumental', 'Demo', "Band's Version", 'Extended Mix', 'Karaoke Version']) {
  no(studio, label(`Song (${v}) · Band`, 'Album', 200));
  no(studio, label(`Song (${v}) · Band`, 'Album', 200), true);
  no(song('Song', v, ['Band'], 'Album', 200), label('Song · Band', 'Album', 200), true);
  yes(song('Song', v, ['Band'], 'Album', 200), label(`Song (${v}) · Band`, 'Album', 200));
}
// covers, other lengths, other remixers, similar titles
no(studio, label('Song · Cover Band', 'Album', 200));
no(studio, label('Song · Band', 'Album', 203));
no(song('Alive', 'Watchers Remix Edit', ['Distinct'], 'TechnoBase.FM Vol. 13', 246), label('Alive (Danceboy Remix Edit) · Distinct', 'Alive', 246)); // real titles
no(studio, label('Song Two · Band', 'Album', 200));
no(studio, label('Song Two · Band', 'Album', 200), true);
no(studio, label('Song (Something) · Band', 'Album', 200));
yes(studio, label('Song (From "The Film") · Band', 'Album', 200), true);
// two concerts: the album or the recording code decides
const live = song('Song', 'Live', ['Band'], 'Live in Rome', 200);
no(live, label('Song (Live) · Band', 'Live in Paris', 200));
yes(live, label('Song (Live) · Band', 'Live in Paris', 200), true);
yes(live, label('Song (Live) · Band', 'Live in Rome', 200));
yes(live, label('Song (Live in Rome) · Band', 'Live in Rome', 200));
// a title that contains a version word
yes(song('Live Forever', '', ['Oasis'], 'Definitely Maybe', 276), label('Live Forever · Oasis', 'Definitely Maybe', 277));
// the artist's own channel; real: the unplugged song that a studio video nearly matched by length
yes(studio, upload('Band - Song (Official Audio)', 'BandVEVO', 200));
no(studio, upload('Band - Song (Live)', 'BandVEVO', 200));
no(studio, upload('Band - Song', 'Some Fan', 200));
no(song('Pennyroyal Tea', '', ['Nirvana'], 'MTV Unplugged In New York', 220), upload('Nirvana - Pennyroyal Tea (Visualizer)', 'NirvanaVEVO', 219));
// not playable here
assert.ok(blockedIn({ blocked: ['CH'] }, 'CH') && blockedIn({ allowed: ['US'] }, 'CH') && !blockedIn({ allowed: ['CH'] }, 'CH') && !blockedIn(undefined, 'CH'));
no(studio, label('Song · Band', 'Album', 200, { restriction: { blocked: ['CH'] } }));
no(studio, label('Song · Band', 'Album', 200, { embeddable: false }));
// the best of several: the same album first
assert.equal(pickSameRecording(studio, [label('Song · Band', 'Greatest Hits', 200, { id: 'hits' }), label('Song · Band', 'Album', 201, { id: 'album' })]).id, 'album');
assert.equal(pickSameRecording(studio, []), null);
console.log('match: all passed');
