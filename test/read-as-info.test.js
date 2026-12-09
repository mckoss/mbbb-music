import test from 'node:test';
import assert from 'node:assert/strict';
import { readAsTargets } from '../src/lib/server/read-as-targets.ts';

const build = {
  musicxmlSha256: 'x'.repeat(64),
  report: {
    parts: [
      { name: 'Trombone 2', drums: false },
      { name: 'Alto Horn 2', drums: false, derivedFrom: 'Trombone 2' },
    ],
  },
};
const readAsInfo = (slug, from, n) => readAsTargets(slug === 'song' ? build : undefined, from, n);

test('a build part can be read as any other instrument', () => {
  const info = readAsInfo('song', 'trombone', 2);
  assert.equal(info.why, null);
  assert.equal(info.source, null);
  assert.ok(info.targets.some((t) => t.to === 'alto-horn'));
  assert.ok(!info.targets.some((t) => t.to === 'trombone'));
});

test('a derived part is read from the part it was made from', () => {
  const info = readAsInfo('song', 'alto-horn', 2);
  assert.equal(info.why, null);
  assert.deepEqual(info.source, { from: 'trombone', partNumber: 2 });
  assert.ok(info.targets.some((t) => t.to === 'trumpet'));
  assert.ok(!info.targets.some((t) => t.to === 'alto-horn' || t.to === 'trombone'));
});

test('a part the build lacks says why', () => {
  assert.match(readAsInfo('song', 'tuba', null).why ?? '', /not one of the LilyPond build/);
  assert.match(readAsInfo('other', 'trombone', 2).why ?? '', /no LilyPond build/);
});
