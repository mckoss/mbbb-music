import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyCorrections, buildCatalog, partDownloadName, descriptorOf, matchIdentifiers, matchKnownSong, songPrefixOf, sourcePriority, canonicalByContent, detectCollectionFolders, folderKey } from '../src/sync/catalog.js';

// A folder of one song's parts (their content is canonical in itself) vs a
// by-instrument collection folder (its files' content is canonical in several
// different song folders). Detection is by CONTENT, immune to filename noise.
const song = (over) => ({ status: 'synced', assetType: 'pdf', instrumentSlug: 'trombone', ...over });
const COLLECTION_MANIFEST = {
  files: {
    // "Song A" — a real song folder with three of its own parts.
    a1: song({ driveFileId: 'a1', sha256: 'a', sourceFolderLabel: 'home', originalFolder: 'Song A', songTitle: 'Song A', songTitleSlug: 'song-a', instrumentSlug: 'trumpet', originalName: 'Song A-Trumpet.pdf' }),
    a2: song({ driveFileId: 'a2', sha256: 'b', sourceFolderLabel: 'home', originalFolder: 'Song A', songTitle: 'Song A', songTitleSlug: 'song-a', originalName: 'Song A-Trombone.pdf' }),
    a3: song({ driveFileId: 'a3', sha256: 'c', sourceFolderLabel: 'home', originalFolder: 'Song A', songTitle: 'Song A', songTitleSlug: 'song-a', instrumentSlug: 'tuba', originalName: 'Song A-Tuba.pdf' }),
    // Real homes for three different songs.
    hx: song({ driveFileId: 'hx', sha256: 'x', sourceFolderLabel: 'home', originalFolder: 'X Song', songTitle: 'X Song', songTitleSlug: 'x-song', originalName: 'X Song-Trombone.pdf' }),
    hy: song({ driveFileId: 'hy', sha256: 'y', sourceFolderLabel: 'home', originalFolder: 'Y Song', songTitle: 'Y Song', songTitleSlug: 'y-song', originalName: 'Y Song-Trombone.pdf' }),
    hz: song({ driveFileId: 'hz', sha256: 'z', sourceFolderLabel: 'home', originalFolder: 'Z Song', songTitle: 'Z Song', songTitleSlug: 'z-song', originalName: 'Z Song-Trombone.pdf' }),
    // "Trombone Box" — a collection: copies of X/Y/Z trombone parts (lower-priority
    // source, so the home copies win canonical).
    b1: song({ driveFileId: 'b1', sha256: 'x', sourceFolderLabel: 'box', originalFolder: 'Trombone Box', songTitle: 'Trombone Box', songTitleSlug: 'trombone-box', originalName: 'X Song-Trombone.pdf' }),
    b2: song({ driveFileId: 'b2', sha256: 'y', sourceFolderLabel: 'box', originalFolder: 'Trombone Box', songTitle: 'Trombone Box', songTitleSlug: 'trombone-box', originalName: 'Y Song-Trombone.pdf' }),
    b3: song({ driveFileId: 'b3', sha256: 'z', sourceFolderLabel: 'box', originalFolder: 'Trombone Box', songTitle: 'Trombone Box', songTitleSlug: 'trombone-box', originalName: 'Z Song-Trombone.pdf' }),
  },
};

test('detectCollectionFolders flags a multi-song folder, not a real song folder', () => {
  const pri = sourcePriority(['home', 'box'], COLLECTION_MANIFEST); // home outranks box
  const { canonical } = canonicalByContent(COLLECTION_MANIFEST, pri);
  const cols = detectCollectionFolders(COLLECTION_MANIFEST, canonical);
  assert.ok(cols.has(folderKey({ sourceFolderLabel: 'box', originalFolder: 'Trombone Box' })), 'the by-instrument box is a collection');
  assert.ok(!cols.has(folderKey({ sourceFolderLabel: 'home', originalFolder: 'Song A' })), 'a one-song folder is not a collection');
});

test('buildCatalog: a collection folder does not become a bogus song', () => {
  const cat = buildCatalog(COLLECTION_MANIFEST, ['home', 'box']);
  assert.ok(!cat.tunes.some((t) => t.slug === 'trombone-box'), 'no "Trombone Box" song');
  assert.ok(cat.tunes.some((t) => t.slug === 'song-a'), 'the real one-song folder survives');
  // The box copies are duplicates that dedupe into the real X/Y/Z songs.
  assert.ok(cat.tunes.some((t) => t.slug === 'x-song'), 'real song X survives');
});

test('canonical pick: a real song folder beats an index folder even from a higher-priority source', () => {
  const manifest = {
    files: {
      idx: { driveFileId: 'i', sha256: 'x', status: 'synced', assetType: 'pdf', sourceFolderLabel: 'high', originalFolder: '50 Indexed By Instrument (INCOMPLETE)', originalName: 'Copy of Trumpet Song.pdf' },
      real: { driveFileId: 'r', sha256: 'x', status: 'synced', assetType: 'pdf', sourceFolderLabel: 'low', originalFolder: 'Song', originalName: 'Trumpet Song.pdf' },
    },
  };
  const pri = sourcePriority(['high', 'low'], manifest); // 'high' outranks 'low'
  const { canonical } = canonicalByContent(manifest, pri);
  assert.equal(canonical.get('x').driveFileId, 'r'); // real-folder copy is primary, not the index copy
});

// A small synthetic manifest exercising dedup, source priority, and bucketing.
const MANIFEST = {
  files: {
    // Bad Guy trumpet part in the higher-priority source.
    a: {
      status: 'synced', sha256: 'h1', assetType: 'pdf',
      songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
      instrument: 'Trumpet', instrumentSlug: 'trumpet', key: null, partNumber: null,
      sourceFolderLabel: 'primary', originalFolder: 'Bad Guy',
      modifiedTime: '2026-01-02T00:00:00.000Z', originalName: 'Bad Guy - Trumpet.pdf',
    },
    // Same bytes (h1), but filed under the index folder in the lower-priority
    // source — must collapse into `a`, not appear as its own "song".
    b: {
      status: 'synced', sha256: 'h1', assetType: 'pdf',
      songTitle: '50 Indexed By Instrument', songTitleSlug: '50-indexed-by-instrument',
      instrument: 'Trumpet', instrumentSlug: 'trumpet',
      sourceFolderLabel: 'secondary', originalFolder: '50 Indexed By Instrument',
      modifiedTime: '2026-01-01T00:00:00.000Z', originalName: 'Copy of Trumpet.pdf',
    },
    c: {
      status: 'synced', sha256: 'h2', assetType: 'mp3',
      songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
      sourceFolderLabel: 'primary', originalFolder: 'Bad Guy',
      modifiedTime: '2026-01-03T00:00:00.000Z', originalName: 'Bad Guy.mp3',
    },
    d: {
      status: 'synced', sha256: 'h3', assetType: 'musescore',
      songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
      sourceFolderLabel: 'primary', originalFolder: 'Bad Guy', originalName: 'Bad Guy.mscz',
    },
    e: {
      status: 'synced', sha256: 'h4', assetType: 'pdf',
      songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
      sourceFolderLabel: 'primary', originalFolder: 'Bad Guy', originalName: 'Bad Guy - Full Score.pdf',
    },
    f: { status: 'ignored|google-drive-shortcut', sha256: 'hx', songTitle: 'Bad Guy', sourceFolderLabel: 'primary' },
    g: {
      status: 'synced', sha256: 'h5', assetType: 'pdf',
      songTitle: 'Iron Man', songTitleSlug: 'iron-man',
      instrument: 'Alto saxophone', instrumentSlug: 'alto-sax', key: 'eflat', partNumber: 2,
      sourceFolderLabel: 'primary', originalFolder: 'Iron Man', originalName: 'Iron Man - Alto Sax 2.pdf',
    },
  },
};

test('buildCatalog groups by song, dedups content, and buckets assets', () => {
  const { tunes, instruments, uniqueCount, liveCount } = buildCatalog(MANIFEST, ['primary', 'secondary']);

  assert.equal(liveCount, 6); // a,b,c,d,e,g (f is ignored)
  assert.equal(uniqueCount, 5); // h1,h2,h3,h4,h5 (h1 shared by a+b)

  assert.deepEqual(tunes.map((t) => t.slug), ['bad-guy', 'iron-man']);

  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.parts.length, 1, 'duplicate trumpet content collapses to one part');
  assert.equal(bad.parts[0].key, 'bflat', "trumpet's default key is folded in");
  assert.equal(bad.audio.length, 1);
  assert.equal(bad.musescore.length, 1);
  assert.equal(bad.scores.length, 1); // instrument-less PDF
  assert.equal(bad.lastModified, '2026-01-03T00:00:00.000Z'); // max across the song
});

test('unreachable shortcuts surface on the tune (with a Drive link) but are not live parts', () => {
  const manifest = {
    files: {
      // A reachable euphonium part (the principal copy).
      ok: {
        status: 'synced', sha256: 'e1', assetType: 'pdf',
        songTitle: 'Iron Man', songTitleSlug: 'iron-man',
        instrument: 'Euphonium', instrumentSlug: 'euphonium',
        sourceFolderLabel: 'primary', originalFolder: 'Iron Man',
        originalName: 'Iron Man - Euphonium.pdf',
      },
      // An older euphonium copy that exists only as an unreadable shortcut.
      un: {
        status: 'unreachable', assetType: 'pdf',
        songTitle: 'Iron Man', songTitleSlug: 'iron-man',
        instrument: 'Euphonium', instrumentSlug: 'euphonium',
        sourceFolderLabel: 'secondary', originalFolder: 'Iron Man',
        originalName: 'Iron Man-V1.0-Euphonium.pdf', shortcutTarget: 'tgt-123',
      },
    },
  };
  const { tunes, liveCount } = buildCatalog(manifest, ['primary', 'secondary']);
  assert.equal(liveCount, 1, 'the unreachable entry is not counted as live');

  const iron = tunes.find((t) => t.slug === 'iron-man');
  assert.equal(iron.parts.length, 1, 'only the reachable part is a real part');
  assert.equal(iron.unreachable.length, 1);
  const u = iron.unreachable[0];
  assert.equal(u.instrumentSlug, 'euphonium');
  assert.equal(u.source, 'secondary');
  assert.equal(u.unreachable, true);
  assert.equal(u.driveUrl, 'https://drive.google.com/file/d/tgt-123/view');
});

test('the index-folder copy is attributed to the real song, not its own entry', () => {
  const { tunes } = buildCatalog(MANIFEST, ['primary', 'secondary']);
  assert.ok(!tunes.some((t) => t.slug === '50-indexed-by-instrument'));
});

test('index/container files match a known song by filename, else go to Extra Files (never a "Misc" title)', () => {
  const manifest = {
    files: {
      // A real song folder establishes "Bad Guy" as a known song.
      real: {
        status: 'synced', sha256: 'b1', assetType: 'pdf',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'primary', originalFolder: 'Bad Guy', originalName: 'Bad Guy - Trumpet.pdf',
        instrument: 'Trumpet', instrumentSlug: 'trumpet',
      },
      // Audio in an index folder, named for a known song -> merges into Bad Guy.
      indexed: {
        status: 'synced', sha256: 'u1', assetType: 'mp3',
        songTitle: '20 Audio Files (INCOMPLETE)', songTitleSlug: '20-audio-files-incomplete',
        sourceFolderLabel: 'primary', originalFolder: '20 Audio Files (INCOMPLETE)',
        originalName: 'Bad Guy - Practice.mp3',
      },
      // An index file for an unknown song -> Extra Files.
      orphan: {
        status: 'synced', sha256: 'u2', assetType: 'pdf',
        songTitle: '50 Indexed By Instrument', songTitleSlug: '50-indexed-by-instrument',
        sourceFolderLabel: 'primary', originalFolder: '50 Indexed By Instrument',
        originalName: 'Funkytown - Trumpet.pdf',
      },
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['primary']);
  assert.ok(!tunes.some((t) => /20-audio|50-indexed/.test(t.slug)), 'index folders are not titles');
  assert.ok(!tunes.some((t) => t.slug === 'misc'), 'there is no "Misc" song');
  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.audio.length, 1, 'the indexed audio merged into Bad Guy by filename');
  assert.equal(extras.length, 1, 'the unknown-song file went to Extra Files');
  assert.equal(extras[0].originalName, 'Funkytown - Trumpet.pdf');
});

test('files from a loose (unfoldered) source are matched by filename or sent to Extra Files', () => {
  const manifest = {
    files: {
      real: {
        status: 'synced', sha256: 'b1', assetType: 'pdf',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'foldered', originalFolder: 'Bad Guy', originalName: 'Bad Guy - Trumpet.pdf',
        instrument: 'Trumpet', instrumentSlug: 'trumpet',
      },
      looseMatch: {
        status: 'synced', sha256: 'l1', assetType: 'mp3',
        sourceFolderLabel: 'loose', // no originalFolder
        originalName: 'Bad_Guy_Sound_Machine-Drumset.mp3',
      },
      looseExtra: {
        status: 'synced', sha256: 'l2', assetType: 'image',
        sourceFolderLabel: 'loose',
        originalName: 'mutiny-bay-logo.jpg',
      },
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['foldered', 'loose'], ['loose']);
  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.audio.length, 1, 'the loose mp3 matched "Bad Guy" via its filename');
  assert.equal(extras.length, 1, 'the unmatched logo went to Extra Files');
  assert.equal(extras[0].originalName, 'mutiny-bay-logo.jpg');
});

test('a song folder linked into a loose source by a folder shortcut is a real song folder', () => {
  // A member drops a shortcut to a song folder into the loose source. Its files
  // keep the folder's song even when their names wouldn't match or cluster
  // (a lone MuseScore master, a full score with no instrument in its name).
  const linked = (sha, name, assetType = 'pdf') => ({
    status: 'synced', sha256: sha, assetType, sourceFolderLabel: 'loose',
    originalFolder: 'Jingle Bell Rock', songTitle: 'Jingle Bell Rock', songTitleSlug: 'jingle-bell-rock',
    songFolderLinked: true, originalName: name,
  });
  const manifest = {
    files: {
      master: linked('j1', 'JBR-final.mscz', 'musescore'),
      score: linked('j2', 'JBR-final.pdf'),
      tbn: { ...linked('j3', 'JBR-final-Trombone.pdf'), instrument: 'Trombone', instrumentSlug: 'trombone' },
      // The same folder name without the shortcut flag stays loose: no song.
      plain: {
        status: 'synced', sha256: 'p1', assetType: 'pdf', sourceFolderLabel: 'loose',
        originalFolder: 'Some Loose Folder', songTitle: 'Some Loose Folder', originalName: 'mystery.pdf',
      },
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['loose'], ['loose']);
  const jbr = tunes.find((t) => t.slug === 'jingle-bell-rock');
  assert.ok(jbr, 'the linked folder became its own song');
  assert.equal(jbr.musescore.length, 1);
  assert.equal(jbr.parts.length + jbr.scores.length, 2);
  assert.ok(!tunes.some((t) => t.slug === 'some-loose-folder'), 'an unlinked loose folder is not a song');
  assert.deepEqual(extras.map((e) => e.originalName), ['mystery.pdf']);
});

test('a loose-source folder named for its files\' song is a song folder, even with one file', () => {
  const inFolder = (sha, folder, name) => ({
    status: 'synced', sha256: sha, assetType: 'pdf', sourceFolderLabel: 'loose',
    originalFolder: folder, songTitle: folder, originalName: name,
  });
  const manifest = {
    files: {
      // A single combined PDF in its own song folder ("The" ignored).
      combined: inFolder('c1', 'Chicken Dance', 'the-chicken-dance.pdf'),
      // A loose part at the source root joins it by its filename.
      rootTpt: {
        status: 'synced', sha256: 'c2', assetType: 'pdf', sourceFolderLabel: 'loose',
        originalName: 'Chicken Dance Trumpets.pdf', instrument: 'Trumpet', instrumentSlug: 'trumpet',
      },
      // A folder whose files are not named for it stays loose.
      other: inFolder('o1', 'Odds and Ends', 'mystery.pdf'),
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['loose'], ['loose']);
  const cd = tunes.find((t) => t.slug === 'chicken-dance');
  assert.ok(cd, 'the named folder became its own song');
  assert.equal(cd.title, 'Chicken Dance');
  assert.deepEqual(cd.scores.map((a) => a.originalName), ['the-chicken-dance.pdf']);
  assert.deepEqual(cd.parts.map((a) => a.originalName), ['Chicken Dance Trumpets.pdf']);
  assert.deepEqual(extras.map((e) => e.originalName), ['mystery.pdf']);
});

test('songPrefixOf strips trailing instrument/key/descriptor tokens', () => {
  assert.equal(songPrefixOf('Anthrax - Trumpet in Bb.pdf'), 'anthrax');
  assert.equal(songPrefixOf('Copy of Pony - Baritone (B.C.).pdf'), 'pony');
  assert.equal(songPrefixOf('Down For My City v2-C_(low)_BC.pdf'), 'down-for-my-city');
  assert.equal(songPrefixOf('You_Move_Ya_Lose-melody-Bb-treble_clef-letter.pdf'), 'you-move-ya-lose');
  // Instrument-prefix pattern: a leading instrument/key run is skipped to reach
  // the song that follows.
  assert.equal(songPrefixOf('Trumpet Medicated Chicken Water.pdf'), 'medicated-chicken-water');
  assert.equal(songPrefixOf('F Horn Medicated Chicken Water.pdf'), 'medicated-chicken-water');
  // A format/section word at the start is NOT skipped, so there's no song prefix.
  assert.equal(songPrefixOf('Score_and_Parts.pdf'), '');
});

test('unfoldered files sharing a song prefix form a new song; a lone file stays Extra', () => {
  const file = (sha, name) => ({
    status: 'synced', sha256: sha, assetType: 'pdf', sourceFolderLabel: 'loose', originalName: name,
  });
  const manifest = {
    files: {
      a: file('a1', 'Anthrax - Trombone.pdf'),
      b: file('b1', 'Anthrax - Trumpet in Bb.pdf'),
      c: file('c1', 'Anthrax - Full Score.pdf'),
      lone: file('l1', 'Funkytown.pdf'), // single file, no sibling -> Extra
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['loose'], ['loose']);
  const anthrax = tunes.find((t) => t.slug === 'anthrax');
  assert.ok(anthrax, 'a new "Anthrax" song was formed from the shared prefix');
  assert.equal(anthrax.title, 'Anthrax');
  assert.equal(anthrax.parts.length + anthrax.scores.length, 3);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].originalName, 'Funkytown.pdf');
});

test('version copies of one instrument exercise are not a song, but go to Extras (#7)', () => {
  // Two versions of one trumpet exercise share the prefix "blues-scales" but are
  // a single voice — they must not be promoted to a phantom song.
  const file = (sha, name) => ({
    status: 'synced', sha256: sha, assetType: 'pdf', sourceFolderLabel: 'loose',
    originalName: name, instrumentSlug: 'trumpet', instrument: 'Trumpet',
  });
  const manifest = {
    files: {
      a: file('s1', 'Trumpet_Blues_Scales_Full.pdf'),
      b: file('s2', 'Trumpet_Blues_Scales_Full-v3.pdf'),
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['loose'], ['loose']);
  assert.ok(!tunes.some((t) => t.slug === 'blues-scales'), 'no phantom "Blues Scales" song');
  assert.deepEqual(
    extras.map((e) => e.originalName).sort(),
    ['Trumpet_Blues_Scales_Full-v3.pdf', 'Trumpet_Blues_Scales_Full.pdf'],
    'both version copies fall to Extras',
  );
});

test('full-band mix is the default recording, ahead of isolated parts (#4)', () => {
  const mp3 = (sha, name, instrumentSlug) => ({
    status: 'synced', sha256: sha, assetType: 'mp3', sourceFolderLabel: 'primary',
    originalFolder: 'Bad Guy', songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
    originalName: name, ...(instrumentSlug ? { instrumentSlug } : {}),
  });
  const manifest = {
    files: {
      // Isolated parts listed first, to prove ordering (not input order) decides.
      d: mp3('d1', 'Bad_Guy-Drumset.mp3', 'drums'),    // detected instrument
      g: mp3('g1', 'Bad_Guy-Glockenspiel.mp3'),        // unclassified -> suffix rule
      f: mp3('f1', 'Bad_Guy.mp3'),                     // the full-band mix
    },
  };
  const { tunes } = buildCatalog(manifest, ['primary']);
  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.audio.length, 3);
  assert.equal(bad.audio[0].originalName, 'Bad_Guy.mp3', 'full-band mix is the default');
});

test('audio defaults to the newest version of the full-band mix (#4)', () => {
  const mp3 = (sha, name, mtime, instrumentSlug) => ({
    status: 'synced', sha256: sha, assetType: 'mp3', sourceFolderLabel: 'primary',
    originalFolder: 'Iron Man', songTitle: 'Iron Man', songTitleSlug: 'iron-man',
    originalName: name, modifiedTime: mtime, ...(instrumentSlug ? { instrumentSlug } : {}),
  });
  const manifest = {
    files: {
      a: mp3('a1', 'Iron Man-V1.0.mp3', '2025-08-04T00:00:00Z'),       // older full mix
      b: mp3('b1', 'Iron Man-V1.2.mp3', '2026-04-21T00:00:00Z'),       // newer full mix
      d: mp3('d1', 'Iron Man-Drum_Kit.mp3', '2026-01-01T00:00:00Z', 'drums'),
    },
  };
  const { tunes } = buildCatalog(manifest, ['primary']);
  const t = tunes.find((x) => x.slug === 'iron-man');
  assert.equal(t.audio[0].originalName, 'Iron Man-V1.2.mp3', 'newest full-band version is the default');
  // The older version is distinct content, so it stays reachable (never hidden);
  // it just sorts after the newer mix and before the isolated stem.
  assert.equal(t.audio[1].originalName, 'Iron Man-V1.0.mp3', 'older version remains, right after the newest');
  assert.equal(t.audio[2].originalName, 'Iron Man-Drum_Kit.mp3', 'isolated stem sorts last');
  assert.equal(t.audio.length, 3, 'both full-mix versions and the drum stem are all present');
});

test('parts carry print format, re-derive lyre part numbers, and keep all distinct versions', () => {
  const p = (sha, name, mt) => ({
    status: 'synced', sha256: sha, assetType: 'pdf', sourceFolderLabel: 'loose', originalName: name,
    instrument: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat', modifiedTime: mt,
  });
  const manifest = {
    files: {
      a: p('a', 'Iron Man-V1.0-Trumpet_1.pdf', '2026-01-01T00:00:00Z'), // letter v1.0
      b: p('b', 'Iron Man-V1.2-Trumpet_1.pdf', '2026-02-01T00:00:00Z'), // letter v1.2 (newer)
      c: p('c', 'Iron Man-V1.0-Trumpet_1-Lyre.pdf', '2026-01-01T00:00:00Z'), // lyre, number hidden by suffix
      d: p('d', 'Iron Man-V1.0-Trumpet_2.pdf', '2026-01-01T00:00:00Z'), // letter part 2
    },
  };
  const { tunes } = buildCatalog(manifest, ['loose'], ['loose']);
  const tpt = tunes.find((t) => t.slug === 'iron-man').parts.filter((x) => x.instrumentSlug === 'trumpet');

  const letter1 = tpt.filter((x) => x.partNumber === 1 && x.format === 'letter');
  // Both versions are distinct content, so both stay reachable (a unique file is
  // never hidden); the newest is the default shown first, the older follows.
  assert.equal(letter1.length, 2, 'distinct version copies of one part/format are both kept');
  assert.equal(letter1[0].originalName, 'Iron Man-V1.2-Trumpet_1.pdf', 'newest version is the default');
  assert.equal(letter1[1].originalName, 'Iron Man-V1.0-Trumpet_1.pdf', 'older version stays reachable');
  assert.ok(tpt.some((x) => x.partNumber === 1 && x.format === 'lyre'), 'lyre part 1 keeps its number');
  assert.ok(tpt.some((x) => x.partNumber === 2 && x.format === 'letter'));
  assert.ok(!tpt.some((x) => x.partNumber == null), 'no undifferentiated unnumbered duplicates');
});

test('generated parts classify Letter/Lyre from the filename token, not page shape', () => {
  // Both generated PDFs have identical LETTER-size geometry (the Lyre art prints
  // in the upper-left of an 8.5×11 sheet for cutting), so only the filename tells
  // them apart. 612×792 pt = 8.5×11 in.
  const gp = (sha, name) => ({
    driveFileId: sha, status: 'synced', sha256: sha, assetType: 'pdf',
    songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
    instrument: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat',
    sourceFolderLabel: 'generated-scores', originalFolder: 'Bad Guy.parts',
    pageWidthPt: 612, pageHeightPt: 792, originalName: name,
  });
  const manifest = {
    files: {
      gl: gp('gl', 'Bad Guy-trumpet-letter.pdf'),
      gy: gp('gy', 'Bad Guy-trumpet-lyre.pdf'),
      // A manually uploaded Drive-library Lyre part with Letter carrier geometry
      // is still presumed purpose-made for Lyre when its title says Lyre.
      ml: {
        driveFileId: 'ml', status: 'synced', sha256: 'ml', assetType: 'pdf',
        songTitle: 'Iron Man', songTitleSlug: 'iron-man',
        instrument: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat',
        sourceFolderLabel: 'scores', originalFolder: 'Iron Man',
        pageWidthPt: 612, pageHeightPt: 792, originalName: 'Iron Man - Trumpet Lyre.pdf',
      },
    },
  };
  const { tunes } = buildCatalog(manifest, ['generated-scores', 'scores'], [], ['generated-scores']);

  const gen = tunes.find((t) => t.slug === 'bad-guy').parts;
  assert.equal(gen.find((p) => p.originalName.includes('lyre')).format, 'lyre', 'generated lyre → lyre by name');
  assert.equal(gen.find((p) => p.originalName.includes('letter')).format, 'letter', 'generated letter → letter by name');

  const manual = tunes.find((t) => t.slug === 'iron-man').parts[0];
  assert.equal(manual.format, 'lyre', 'a manual Lyre-titled part is trusted over page shape');
});

test('distinct copies of one slot order by source priority, newest as tiebreak — none hidden', () => {
  const p = (sha, name, source, mt) => ({
    status: 'synced', sha256: sha, assetType: 'pdf', sourceFolderLabel: source,
    originalFolder: 'Iron Man', songTitle: 'Iron Man', songTitleSlug: 'iron-man',
    originalName: name, instrument: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat', modifiedTime: mt,
  });
  const manifest = {
    files: {
      // Two genuinely different files on the same euphonium-style slot: the
      // higher-priority source's copy is OLDER than the lower-priority one.
      a: p('a', 'Iron Man-Trumpet.pdf', 'secondary', '2026-05-01T00:00:00Z'), // newer, lower priority
      b: p('b', 'Iron Man-Trumpet.pdf', 'primary', '2024-01-01T00:00:00Z'),   // older, higher priority
    },
  };
  // 'primary' is listed first => higher priority than 'secondary'.
  const tpt = buildCatalog(manifest, ['primary', 'secondary'])
    .tunes.find((t) => t.slug === 'iron-man')
    .parts.filter((x) => x.instrumentSlug === 'trumpet');
  assert.equal(tpt.length, 2, 'both distinct copies are kept (neither is hidden)');
  assert.equal(tpt[0].source, 'primary', 'higher-priority source is the default, even though it is older');
  assert.equal(tpt[1].source, 'secondary', 'lower-priority copy stays reachable');
});

test('matchKnownSong matches by embedded title (both prefix directions)', () => {
  const known = [
    { slug: 'baile-inolvidable', title: 'BAILE INOLVIDABLE', tokens: ['baile', 'inolvidable'] },
    { slug: 'bad-guy', title: 'Bad Guy', tokens: ['bad', 'guy'] },
    { slug: 'hot-to-go', title: 'Hot to Go', tokens: ['hot', 'to', 'go'] },
  ].sort((a, b) => b.tokens.length - a.tokens.length);
  assert.equal(matchKnownSong('Bad_Guy_Sound_Machine-Euphonium.mp3', known)?.title, 'Bad Guy'); // song ⊆ file
  assert.equal(matchKnownSong('Hot to Go! - Trumpet 1.pdf', known)?.title, 'Hot to Go');
  assert.equal(matchKnownSong('Baile.mp3', known)?.title, 'BAILE INOLVIDABLE'); // file ⊆ song
  assert.equal(matchKnownSong('Copy of Bad Guy - Tuba.pdf', known)?.title, 'Bad Guy'); // "Copy of" stripped
  assert.equal(matchKnownSong('Funkytown.pdf', known), null); // unknown song
});

test('explicit key and part number survive', () => {
  const { tunes } = buildCatalog(MANIFEST, ['primary', 'secondary']);
  const iron = tunes.find((t) => t.slug === 'iron-man');
  assert.equal(iron.parts[0].key, 'eflat');
  assert.equal(iron.parts[0].partNumber, 2);
});

test('instruments are listed once, sorted by label', () => {
  const { instruments } = buildCatalog(MANIFEST, ['primary', 'secondary']);
  assert.deepEqual(instruments, [
    { slug: 'alto-sax', label: 'Alto saxophone', key: 'eflat' },
    { slug: 'trumpet', label: 'Trumpet', key: 'bflat' },
  ]);
});

test('partDownloadName builds a standardized filename', () => {
  assert.equal(
    partDownloadName('iron-man', { instrumentSlug: 'alto-sax', key: 'eflat', partNumber: 2 }),
    'mbbb-iron-man-alto-sax-eflat-part2.pdf',
  );
  assert.equal(descriptorOf(MANIFEST.files.g), 'alto-sax-eflat-2');
});

test('matchIdentifiers lets an asset be opened by its song/type key or by filename', () => {
  // A loose logo image in the Misc bucket — the case `open mutiny-bay-logo.jpg`
  // must work, not only the coarse `misc-image` key.
  const logo = { assetType: 'image', songTitle: 'Misc', songTitleSlug: 'misc', originalName: 'mutiny-bay-logo.jpg' };
  const ids = matchIdentifiers(logo);
  assert.ok(ids.includes('misc-image'), 'song/type key');
  assert.ok(ids.includes('mutiny-bay-logo'), 'filename stem (no extension)');
  assert.ok(ids.includes('mutiny-bay-logo-jpg'), 'full filename slug');
  // The user-typed `mutiny-bay-logo.jpg` slugifies to a value covered above.
  assert.ok(ids.some((id) => id.startsWith('mutiny-bay-logo')));

  // Instrument parts still expose their descriptor key.
  const part = { assetType: 'pdf', songTitleSlug: 'iron-man', instrumentSlug: 'trumpet', key: 'bflat', originalName: 'Iron Man - Trumpet.pdf' };
  assert.ok(matchIdentifiers(part).includes('iron-man-trumpet-bflat'));
});

test('images bucket inline, docx/zip bucket as downloads; a song-less file goes to Extra Files', () => {
  const manifest = {
    files: {
      img: {
        status: 'synced', sha256: 'i1', assetType: 'image',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'primary', originalFolder: 'Bad Guy', originalName: 'cover.jpg',
      },
      doc: {
        status: 'synced', sha256: 'd1', assetType: 'doc',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'primary', originalFolder: 'Bad Guy', originalName: 'Notes.docx',
      },
      zip: {
        // No song folder and no song embedded in the name -> Extra Files.
        status: 'synced', sha256: 'z1', assetType: 'archive',
        sourceFolderLabel: 'primary', originalName: 'Stage Plot.zip',
      },
    },
  };
  const { tunes, extras } = buildCatalog(manifest, ['primary']);

  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.images.length, 1);
  assert.equal(bad.images[0].originalName, 'cover.jpg');
  assert.equal(bad.images[0].assetType, 'image');
  assert.equal(bad.files.length, 1); // the docx
  assert.equal(bad.files[0].assetType, 'doc');

  assert.ok(!tunes.some((t) => t.slug === 'misc'), 'no "Misc" song');
  assert.equal(extras.length, 1);
  assert.equal(extras[0].originalName, 'Stage Plot.zip');
  assert.equal(extras[0].assetType, 'archive');
});

test('a manual part for an instrument the generated set lacks is not masked', () => {
  // The band adds an alto horn part (hand-transposed from trombone) to a song
  // whose MuseScore build has no alto horn. Masking it would leave alto horn
  // players with nothing; a manual trombone part, replaced by a generated one,
  // is still masked.
  const song = { songTitle: 'Hot To Go', songTitleSlug: 'hot-to-go', status: 'synced', assetType: 'pdf' };
  const manifest = {
    files: {
      h1: { ...song, driveFileId: 'h1', sha256: 'a1', instrument: 'Alto horn', instrumentSlug: 'alto-horn', key: 'eflat',
        sourceFolderLabel: 'scores', originalFolder: 'Hot To Go', originalName: 'Hot To Go - Alto Horn in Eb (from Trombone).pdf' },
      t1: { ...song, driveFileId: 't1', sha256: 'a2', instrument: 'Trombone', instrumentSlug: 'trombone',
        sourceFolderLabel: 'scores', originalFolder: 'Hot To Go', originalName: 'Hot To Go - Trombone.pdf' },
      g1: { ...song, sha256: 'a3', instrument: 'Trombone', instrumentSlug: 'trombone',
        sourceFolderLabel: 'generated-scores', originalFolder: 'Hot To Go.parts', originalName: 'Hot To Go-trombone-letter.pdf' },
    },
  };
  const { tunes, instruments } = buildCatalog(manifest, ['generated-scores', 'scores'], [], ['generated-scores']);
  const tune = tunes.find((t) => t.slug === 'hot-to-go');
  assert.deepEqual(tune.parts.map((p) => p.originalName).sort(), ['Hot To Go - Alto Horn in Eb (from Trombone).pdf', 'Hot To Go-trombone-letter.pdf']);
  assert.deepEqual(tune.masked.map((m) => m.originalName), ['Hot To Go - Trombone.pdf']);
  assert.ok(instruments.some((i) => i.slug === 'alto-horn'), 'alto horn is selectable');
});

test('app-generated scores mask manual score PDFs for the same song, keeping audio + master', () => {
  const manifest = {
    files: {
      // Manually-created Bad Guy folder: a messy trumpet part and full score (to be
      // masked), plus an mp3 and the MuseScore master (to be kept).
      m1: {
        driveFileId: 'm1', status: 'synced', sha256: 'h1', assetType: 'pdf',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        instrument: 'Trumpet', instrumentSlug: 'trumpet',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad Guy - Tpt FINAL v3.pdf',
      },
      m2: {
        driveFileId: 'm2', status: 'synced', sha256: 'h2', assetType: 'pdf',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad Guy - Full Score.pdf',
      },
      m3: {
        status: 'synced', sha256: 'h3', assetType: 'mp3',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad Guy.mp3',
      },
      m4: {
        status: 'synced', sha256: 'h4', assetType: 'musescore',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad Guy.mscz',
      },
      // Generated standardized trumpet part (sync strips the ".parts" folder suffix,
      // so songTitleSlug is the bare song).
      g1: {
        status: 'synced', sha256: 'h5', assetType: 'pdf',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        instrument: 'Trumpet', instrumentSlug: 'trumpet',
        sourceFolderLabel: 'generated-scores', originalFolder: 'Bad Guy.parts', originalName: 'Bad Guy-trumpet-letter.pdf',
      },
      // A song with no generated scores is untouched.
      o1: {
        status: 'synced', sha256: 'h6', assetType: 'pdf',
        songTitle: 'Iron Man', songTitleSlug: 'iron-man',
        instrument: 'Tuba', instrumentSlug: 'tuba',
        sourceFolderLabel: 'scores', originalFolder: 'Iron Man', originalName: 'Iron Man - Tuba.pdf',
      },
    },
  };
  // The generated source listed first (highest priority) and flagged generated.
  const { tunes } = buildCatalog(manifest, ['generated-scores', 'scores'], [], ['generated-scores']);

  const bad = tunes.find((t) => t.slug === 'bad-guy');
  assert.equal(bad.parts.length, 1, 'only the generated trumpet part remains');
  assert.equal(bad.parts[0].generated, true);
  assert.equal(bad.parts[0].originalName, 'Bad Guy-trumpet-letter.pdf');
  assert.equal(bad.scores.length, 0, 'the manual full score is masked');
  assert.equal(bad.audio.length, 1, 'practice audio is kept');
  assert.equal(bad.musescore.length, 1, 'the MuseScore master is always kept');

  // Masked manual files are preserved (not discarded) for the File Info page,
  // each tagged with the bucket it came from, and still carry a Drive id to click.
  assert.equal(bad.masked.length, 2, 'the masked manual part + score are kept for File Info');
  const maskedNames = bad.masked.map((m) => m.originalName).sort();
  assert.deepEqual(maskedNames, ['Bad Guy - Full Score.pdf', 'Bad Guy - Tpt FINAL v3.pdf']);
  assert.deepEqual(bad.masked.map((m) => m.bucket).sort(), ['parts', 'scores']);
  assert.ok(bad.masked.every((m) => m.driveFileId && !('_mtime' in m)), 'clickable, no transient field');

  const iron = tunes.find((t) => t.slug === 'iron-man');
  assert.equal(iron.parts.length, 1, 'a song with no generated scores is unaffected');
  assert.ok(!iron.parts[0].generated, 'and its parts are not flagged generated');
  assert.equal(iron.masked.length, 0, 'a non-generated song has nothing masked');
});

test('the app-generated "-band.mp3" is the primary MuseScore Audio, additive (never masks manual audio)', () => {
  const manifest = {
    files: {
      // The app-generated full-band mix in the generated source's .parts folder.
      g: {
        status: 'synced', sha256: 'b1', assetType: 'mp3',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'generated-scores', originalFolder: 'Bad Guy.parts',
        originalName: 'bad-guy-band.mp3',
      },
      // A manual full-band mix and an isolated stem — both must survive (no masking).
      m: {
        status: 'synced', sha256: 'm1', assetType: 'mp3',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad_Guy.mp3',
      },
      d: {
        status: 'synced', sha256: 'd1', assetType: 'mp3', instrumentSlug: 'drums',
        songTitle: 'Bad Guy', songTitleSlug: 'bad-guy',
        sourceFolderLabel: 'scores', originalFolder: 'Bad Guy', originalName: 'Bad_Guy-Drumset.mp3',
      },
    },
  };
  const { tunes } = buildCatalog(manifest, ['generated-scores', 'scores'], [], ['generated-scores']);
  const bad = tunes.find((t) => t.slug === 'bad-guy');

  assert.equal(bad.audio.length, 3, 'all three recordings are kept — generated audio is additive, not masking');
  assert.equal(bad.masked.length, 0, 'no audio is masked');
  assert.equal(bad.audio[0].originalName, 'bad-guy-band.mp3', 'the MuseScore mix sorts first / is the default');
  assert.equal(bad.audio[0].museScore, true, 'and is tagged so the UI labels it "MuseScore Audio"');
  // The manual full mix and the isolated stem remain, after the generated mix.
  assert.ok(bad.audio.some((a) => a.originalName === 'Bad_Guy.mp3'), 'the manual full mix is still present');
  assert.ok(bad.audio.some((a) => a.originalName === 'Bad_Guy-Drumset.mp3'), 'the isolated stem is still present');
  assert.ok(bad.audio.slice(1).every((a) => !a.museScore), 'only the generated mix carries the museScore flag');
});

// --- Files deleted in Drive stay in the library until archived --------------

test('a file deleted in Drive stays in its song, flagged, until an admin archives it', () => {
  const base = { sourceFolderLabel: 'S', originalFolder: 'Baile', songTitle: 'Baile', songTitleSlug: 'baile', assetType: 'pdf' };
  const manifest = {
    files: {
      gone: { ...base, driveFileId: 'gone', originalName: 'Baile - Tuba.pdf', instrument: 'Tuba', instrumentSlug: 'tuba', sha256: 'g', status: 'deleted' },
      never: { ...base, driveFileId: 'never', originalName: 'Baile - Flute.pdf', instrument: 'Flute', instrumentSlug: 'flute', sha256: 'n', status: 'deleted', statusBeforeRemoval: 'pending' },
    },
  };
  const parts = (m) => buildCatalog(m, ['S']).tunes[0]?.parts ?? [];
  // Older manifests carry no statusBeforeRemoval: a deleted file with content was downloaded.
  assert.deepEqual(parts(manifest).map((p) => [p.driveFileId, p.removedFromDrive]), [['gone', true]]);

  const archived = applyCorrections(manifest, { file: { gone: { archived: 'true' } }, folder: {} });
  assert.deepEqual(parts(archived), []);
  const unarchived = applyCorrections(manifest, { file: { gone: { archived: 'false' } }, folder: {} });
  assert.equal(parts(unarchived).length, 1);
});

test('a copy still in Drive is preferred over one removed from Drive', () => {
  const base = { sourceFolderLabel: 'S', originalFolder: 'Baile', songTitle: 'Baile', songTitleSlug: 'baile', assetType: 'pdf', instrument: 'Tuba', instrumentSlug: 'tuba' };
  // Same slot, different bytes: the live copy is the default even though the removed one is newer.
  const slot = buildCatalog({ files: {
    old: { ...base, driveFileId: 'old', originalName: 'Baile - Tuba.pdf', sha256: 'a', status: 'deleted', modifiedTime: '2026-09-01' },
    cur: { ...base, driveFileId: 'cur', originalName: 'Baile - Tuba.pdf', sha256: 'b', status: 'synced', modifiedTime: '2026-01-01' },
  } }, ['S']).tunes[0].parts;
  assert.deepEqual(slot.map((p) => p.driveFileId), ['cur', 'old']);
  // Same bytes: the live copy is the canonical one.
  const same = buildCatalog({ files: {
    old: { ...base, driveFileId: 'old', originalName: 'Baile - Tuba.pdf', sha256: 'a', status: 'deleted' },
    cur: { ...base, driveFileId: 'cur', originalName: 'Baile - Tuba.pdf', sha256: 'a', status: 'synced' },
  } }, ['S']).tunes[0].parts;
  assert.deepEqual(same.map((p) => [p.driveFileId, !!p.removedFromDrive]), [['cur', false]]);
});
