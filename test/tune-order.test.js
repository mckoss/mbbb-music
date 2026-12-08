import test from 'node:test';
import assert from 'node:assert/strict';
import { byTitle } from '../src/lib/tune-order.ts';

test('byTitle sorts by the displayed title, not the slug', () => {
  const tunes = [
    { slug: 'brooklyn', title: 'Brooklyn' },
    { slug: 'beyonce-freedom', title: 'Freedom' },
    { slug: 'bella-ciao', title: 'Bella Ciao' },
    { slug: 'baile', title: 'BAILE INOLVIDABLE' },
    { slug: 'amores', title: 'Amores de Montaña' },
    { slug: '10-x', title: '10 Little Things' },
    { slug: '9-to-5', title: '9 to 5' },
  ];
  assert.deepEqual(tunes.sort(byTitle).map((t) => t.title), ['9 to 5', '10 Little Things', 'Amores de Montaña', 'BAILE INOLVIDABLE', 'Bella Ciao', 'Brooklyn', 'Freedom']);
});
