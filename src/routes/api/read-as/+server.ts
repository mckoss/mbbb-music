// "Read as" transpositions for the score viewer (src/lib/server/read-as.ts).
//   GET  /api/read-as?slug=…&from=…&partNumber=…  → { targets, why }  what this part can be read as
//   POST /api/read-as { slug, from, partNumber, to, octave?, timeZone? } → { ok }  made on demand, then kept
// Any signed-in member may ask for one.
import { error, json } from '@sveltejs/kit';

import { makeReading, readAsInfo } from '$lib/server/read-as';

const partNumberOf = (v: unknown) => (v == null || v === '' || !Number.isInteger(Number(v)) ? null : Number(v));

export function GET({ url, locals }) {
  if (!locals.user) throw error(401, 'Sign in first');
  const slug = url.searchParams.get('slug') ?? '';
  const from = url.searchParams.get('from') ?? '';
  return json(readAsInfo(slug, from, partNumberOf(url.searchParams.get('partNumber'))), { headers: { 'cache-control': 'no-store' } });
}

export async function POST({ request, locals }) {
  if (!locals.user) throw error(401, 'Sign in first');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const slug = typeof body?.slug === 'string' ? body.slug : '';
  const from = typeof body?.from === 'string' ? body.from : '';
  const to = typeof body?.to === 'string' ? body.to : '';
  if (!slug || !from || !to) throw error(400, 'slug, from and to are required');
  try {
    await makeReading(
      slug,
      { from, partNumber: partNumberOf(body?.partNumber), to, octave: Number(body?.octave) || 0 },
      locals.user.email ?? null,
      typeof body?.timeZone === 'string' ? body.timeZone : null,
    );
    return json({ ok: true });
  } catch (err) {
    throw error(409, err instanceof Error ? err.message : String(err));
  }
}
