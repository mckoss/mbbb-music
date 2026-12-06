// Practice mixes for the practice player (src/lib/server/practice-mix.ts).
//   GET  /api/practice-mix?slug=…           → { tracks }   what can be mixed
//   POST /api/practice-mix { slug, track, mode } → { sha256, label }  made on demand, then kept
import { error, json } from '@sveltejs/kit';

import { mixTracksFor, practiceMix } from '$lib/server/practice-mix';

export function GET({ url, locals }) {
  if (!locals.user) throw error(401, 'Sign in first');
  const slug = url.searchParams.get('slug') ?? '';
  return json({ tracks: mixTracksFor(slug) }, { headers: { 'cache-control': 'no-store' } });
}

export async function POST({ request, locals }) {
  if (!locals.user) throw error(401, 'Sign in first');
  const body = (await request.json().catch(() => null)) as { slug?: unknown; track?: unknown; mode?: unknown } | null;
  const slug = typeof body?.slug === 'string' ? body.slug : '';
  const track = Number(body?.track);
  const mode = body?.mode === 'boost' || body?.mode === 'minus' ? body.mode : null;
  if (!slug || !Number.isInteger(track) || track < 1 || !mode) throw error(400, 'slug, track and mode (boost | minus) are required');
  try {
    const mix = await practiceMix(slug, track, mode, locals.user.email ?? null);
    return json({ sha256: mix.sha256, label: mix.label });
  } catch (err) {
    throw error(404, err instanceof Error ? err.message : String(err));
  }
}
