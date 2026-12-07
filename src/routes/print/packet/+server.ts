// Combined-PDF download for a bulk print from the library: the songs a member
// ticked on /print, for one instrument and format, merged into one PDF in the
// order sent. A POST (the song list can be long), but it changes nothing.
import { readFile } from 'node:fs/promises';

import { error } from '@sveltejs/kit';

import { getCatalog, casPath } from '$lib/server/library';
import { instrumentDisplay } from '$lib/format';
import type { Catalog } from '$lib/types';
import { libraryCharts, buildPacketPdf } from '$lib/server/packet';

const MAX_SONGS = 1000;

export async function POST({ request }) {
  let body: { instrument?: unknown; format?: unknown; songs?: unknown; scores?: unknown };
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }
  const instrument = typeof body.instrument === 'string' ? body.instrument : '';
  const format = body.format === 'lyre' ? 'lyre' : 'letter';
  const songs = Array.isArray(body.songs) ? body.songs.filter((s): s is string => typeof s === 'string').slice(0, MAX_SONGS) : [];
  if (!songs.length) throw error(400, 'No songs chosen');

  const catalog = getCatalog() as unknown as Catalog;
  const charts = libraryCharts(catalog, songs, instrument, format, { scores: body.scores === true });
  if (charts.length === 0) throw error(404, 'None of these songs has music for this instrument and format');

  const inst = catalog.instruments.find((i) => i.slug === instrument);
  const instLabel = inst ? instrumentDisplay(inst.label, inst.key) : instrument;
  const pdf = await buildPacketPdf(charts, (sha) => readFile(casPath(sha)), {
    title: `MBBB — ${instLabel} (${format === 'lyre' ? 'Lyre' : 'Letter'})`,
    lyreMode: format === 'lyre',
  });
  if (!pdf) throw error(404, 'No music could be assembled into a PDF');

  return new Response(pdf as unknown as BodyInit, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(pdf.byteLength),
      'cache-control': 'no-store',
    },
  });
}
