<script lang="ts">
  // The shared practice-player organ: part picker + recording picker +
  // chosen-take state + compact transport + no-recording fallback. Used by every practice surface
  // (score overlay's practice bar and score-view player row, the gig set
  // practice bar) so the behavior can't drift between them. Parents provide
  // part choices because they own score resolution; back arrows and set
  // navigation remain surrounding chrome.
  //
  // Renders as a fragment (no wrapper element) so the picker and player sit as
  // direct flex children of whatever bar contains them.
  import AudioPlayer from './AudioPlayer.svelte';
  import { audioLabel } from '$lib/format';
  import { writeFetch } from '$lib/client-version';
  import { matchTrack, mixLabel, type MixMode, type MixTrack } from '$lib/practice-mix';
  import type { Tune } from '$lib/types';

  interface PartOption {
    value: string;
    label: string;
  }

  let {
    tune,
    partOptions = [],
    selectedPart = '',
    practicePart = null,
    onPartChange
  }: {
    tune: Tune | null;
    partOptions?: PartOption[];
    selectedPart?: string;
    /** The part being practised, for "boosted" / "minus" mixes of it. */
    practicePart?: { instrumentSlug: string | null; partNumber: number | null } | null;
    onPartChange?: (value: string) => void;
  } = $props();

  const audios = $derived(tune?.audio ?? []);

  // Practice mixes: the song's LilyPond band MIDI, one track per staff. Which
  // tracks exist is asked once per song; offline, there are simply none.
  let mixTracks = $state<MixTrack[]>([]);
  $effect(() => {
    const slug = tune?.slug;
    mixTracks = [];
    if (!slug) return;
    let live = true;
    fetch(`/api/practice-mix?slug=${encodeURIComponent(slug)}`)
      .then((r) => (r.ok ? r.json() : { tracks: [] }))
      .then((d) => live && (mixTracks = d.tracks ?? []))
      .catch(() => {});
    return () => {
      live = false;
    };
  });
  const mixTrack = $derived(practicePart ? matchTrack(mixTracks, practicePart) : null);
  const mixOptions = $derived(
    mixTrack
      ? (['boost', 'minus'] as MixMode[]).map((mode) => ({ value: `mix:${mode}`, mode, label: mixLabel(mixTrack.name, mode) }))
      : []
  );

  // The chosen recording: a catalog take (by sha) or a mix ("mix:boost").
  // Default to the first take (the catalog orders the full-band mix first);
  // reset whenever the song changes.
  let choice = $state<string | null>(null);
  $effect(() => {
    void tune?.slug;
    choice = (tune?.audio ?? [])[0]?.sha256 ?? null;
  });
  const chosenMix = $derived(mixOptions.find((o) => o.value === choice) ?? null);
  // A mix that is no longer offered (another part picked with no track) falls back to the band.
  $effect(() => {
    if (choice?.startsWith('mix:') && !chosenMix && mixTracks.length) choice = audios[0]?.sha256 ?? null;
  });
  const chosen = $derived(chosenMix ? null : (audios.find((a) => a.sha256 === choice) ?? audios[0] ?? null));

  // A mix is made on the server the first time anyone picks it (several
  // seconds), then kept; remember the ones fetched this session.
  const mixShas = new Map<string, string>();
  let mixSha = $state<string | null>(null);
  let mixState = $state<'idle' | 'preparing' | 'failed'>('idle');
  $effect(() => {
    const slug = tune?.slug;
    const track = mixTrack?.track;
    const mode = chosenMix?.mode;
    if (!slug || !track || !mode) {
      mixSha = null;
      mixState = 'idle';
      return;
    }
    const key = `${slug}|${track}|${mode}`;
    const known = mixShas.get(key);
    if (known) {
      mixSha = known;
      mixState = 'idle';
      return;
    }
    let live = true;
    mixSha = null;
    mixState = 'preparing';
    writeFetch('/api/practice-mix', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug, track, mode })
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { sha256: string }) => {
        mixShas.set(key, d.sha256);
        if (live) {
          mixSha = d.sha256;
          mixState = 'idle';
        }
      })
      .catch(() => live && (mixState = 'failed'));
    return () => {
      live = false;
    };
  });
  const playSha = $derived(chosenMix ? mixSha : (chosen?.sha256 ?? null));
  const playTitle = $derived(chosenMix ? `${tune?.title ?? ''} — ${chosenMix.label}` : (tune?.title ?? ''));
</script>

{#if partOptions.length > 1}
  <select
    class="part-sel"
    value={selectedPart}
    onchange={(e) => onPartChange?.(e.currentTarget.value)}
    aria-label="Part"
  >
    {#each partOptions as option (option.value)}
      <option value={option.value}>{option.label}</option>
    {/each}
  </select>
{/if}

{#if audios.length + mixOptions.length > 1}
  <select
    class="rec-sel"
    value={chosenMix ? chosenMix.value : (chosen?.sha256 ?? '')}
    onchange={(e) => (choice = e.currentTarget.value)}
    aria-label="Recording"
  >
    {#each audios as a (a.sha256)}
      <option value={a.sha256}>{audioLabel(a.originalName, a.museScore, a.lilypond, a.omrDraft)}</option>
    {/each}
    {#each mixOptions as m (m.value)}
      <option value={m.value}>{m.label}</option>
    {/each}
  </select>
{/if}

{#if chosenMix && mixState === 'preparing'}
  <span class="no-audio" role="status">Preparing your mix… (the first time takes a few seconds)</span>
{:else if chosenMix && mixState === 'failed'}
  <span class="no-audio" role="status">Couldn't make this mix right now — try again, or pick the band recording.</span>
{:else if playSha}
  <AudioPlayer compact sha={playSha} title={playTitle} tempoOverride={chosenMix ? (tune?.tempo ?? null) : undefined} />
{:else}
  <span class="no-audio">No recording for this song.</span>
{/if}

<style>
  /* Styled for the dark bars all practice surfaces share. */
  .part-sel,
  .rec-sel {
    min-height: 44px;
    border-radius: 6px;
    border: 1px solid rgba(255, 253, 247, 0.25);
    background: #2c2d31;
    color: #fffdf7;
    padding: 0 8px;
    max-width: 32vw;
    flex: none;
  }

  .part-sel {
    max-width: 22vw;
  }

  /* Fills the player's slot when a song has no recording, so anything pinned
     after it (set navigation) still sits flush right. */
  .no-audio {
    flex: 1;
    color: #b9b6ac;
    font-size: 0.85rem;
  }
</style>
