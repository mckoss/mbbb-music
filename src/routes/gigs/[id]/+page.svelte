<script lang="ts">
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto, pushState, replaceState } from '$app/navigation';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { markSelfMutation } from '$lib/self-update';
  import { track } from '$lib/track';
  import type { Gig, GigSet } from '$lib/gig';
  import {
    canEditGigs,
    formatGigDate,
    importSourcesFor,
    formatGigTime,
    formatGigTimes,
    formatGigTimeRange,
    isValidDate,
    mapsUrl,
    urlHost,
  } from '$lib/gig';
  import { gigCalendar, googleEventUrl } from '$lib/ics';
  import type { Catalog, Tune } from '$lib/types';
  import { instrumentSlug, printFormat, type PrintFormat } from '$lib/stores';
  import { activePdfs, activeScore, activeScoreForRun, partsForFormat, transpositionsFor } from '$lib/resolve';
  import { partChoices } from '$lib/stores';
  import { preferenceKey } from '$lib/part-preferences';
  import { instrumentDisplay, partOptionLabel, partShortLabel } from '$lib/format';
  import { ASSIGNABLE_STATUSES } from '$lib/song-status';
  import { assetIndexFor, urlForSha } from '$lib/asset-urls';
  import { scoreSearch } from '$lib/nav';
  import { rsvpLabel, type RsvpStatus } from '$lib/rsvp';
  import {
    instrumentLabel,
    instrumentGlyph,
    instrumentHasImage,
    instrumentImageSrc,
  } from '$lib/members';
  import PdfPager from '$lib/components/PdfPager.svelte';
  import PracticePlayer from '$lib/components/PracticePlayer.svelte';
  import OfflineGigButton from '$lib/components/OfflineGigButton.svelte';
  import MemberMapCanvas from '$lib/components/MemberMapCanvas.svelte';
  import { inferGigCoordinates, isMapCoordinate, type GigMapLocation } from '$lib/member-map';

  const gig = $derived(page.data.gig as Gig);
  const catalog = $derived(page.data.catalog as Catalog);
  const canEdit = $derived(canEditGigs(page.data.user?.role));
  const importSources = $derived(importSourcesFor(gig, page.data.gigs as Gig[]));

  // --- Attendance / RSVP ----------------------------------------------------
  // The roster + my own reply come from the server load (+page.server.ts), which
  // reads the RSVP store and joins each reply to the member's display info.
  interface Attendee {
    email: string;
    name: string;
    instrumentSlug: string | null;
    avatarRev: string;
    isFormer: boolean;
    status: RsvpStatus | null;
    sheetConflict?: string;
  }
  // Which roster row's Gig Sheet Conflict explanation is open (by email).
  let openConflict = $state<string | null>(null);
  interface RsvpData {
    yes: Attendee[];
    maybe: Attendee[];
    no: Attendee[];
    notReplied: { email: string; name: string }[];
    myStatus: RsvpStatus | null;
  }
  const rsvp = $derived(page.data.rsvp as RsvpData);
  const myStatus = $derived(rsvp?.myStatus ?? null);
  const RSVP_CHOICES: RsvpStatus[] = ['yes', 'maybe', 'no'];
  const hasReplies = $derived(
    Boolean(rsvp && (rsvp.yes.length || rsvp.maybe.length || rsvp.no.length))
  );
  const avatarUrl = (a: Attendee) =>
    `/members/${encodeURIComponent(a.email)}/avatar?v=${encodeURIComponent(a.avatarRev)}`;

  // Record a gig view from the client (the page no longer has a server load).
  // Skipped in perform mode — that's a performance, logged below. Offline views
  // are queued by the service worker and replayed when back online.
  let viewedGig = '';
  $effect(() => {
    if (!browser || page.url.searchParams.has('perform')) return;
    if (viewedGig === gig.id) return;
    viewedGig = gig.id;
    track('gig-view', gig.name, gig.id);
  });

  // Record a set run when entering it (?perform=<setId>[&mode=practice]), as a
  // performance or a practice run — the same split the score overlay records.
  let lastPerform = '';
  $effect(() => {
    if (!browser) return;
    const sp = page.url.searchParams;
    const setId = sp.get('perform');
    if (!setId) {
      lastPerform = '';
      return;
    }
    const mode = sp.get('mode') === 'practice' ? 'practice' : 'performance';
    const key = `${gig.id}|${setId}|${mode}`;
    if (key === lastPerform) return;
    lastPerform = key;
    track(mode, gig.name, `set:${setId}`);
  });

  // Friendly, slug-based chart URLs (no raw sha in the address bar / save name).
  const assetIndex = $derived(assetIndexFor(catalog));
  const openUrl = (sha: string) => urlForSha(assetIndex, sha) ?? `/blob/${sha}`;
  // Open a chart in the in-app viewer (a back arrow returns here) rather than a
  // raw PDF in a new tab — which is a dead-end in the installed standalone PWA.
  const viewHref = (sha: string, title: string) =>
    `/view/${sha}?title=${encodeURIComponent(title)}&from=${encodeURIComponent(page.url.pathname)}`;

  // Global instrument/format (cookie/URL backed) drive every chart we resolve.
  const instrument = $derived($instrumentSlug);
  const format = $derived($printFormat as PrintFormat);

  // slug -> Tune lookup for titles and score resolution.
  const bySlug = $derived(new Map(catalog.tunes.map((t) => [t.slug, t])));
  const titleOf = (slug: string) => bySlug.get(slug)?.title ?? slug;

  // The pool an organizer/admin can add to a set: songs in a "current" status. Always /
  // Active / Learning are the assignable statuses minus the long-term Archive.
  const ADDABLE = new Set(['Always', 'Active', 'Learning']);
  const addable = $derived(
    catalog.tunes
      .filter((t) => ADDABLE.has(t.status))
      .sort((a, b) => a.title.localeCompare(b.title))
  );

  // Default enhance (re-run loads + reset the form) plus a self-edit mark on
  // success, so the layout silently refreshes this detail page with the new data
  // rather than nudging — it's your own edit landing.
  const selfEdit: SubmitFunction = () => async ({ update, result }) => {
    await update();
    if (result.type === 'success') markSelfMutation();
  };

  let online = $state(true);
  let offlineEditMessage = $state('');
  $effect(() => {
    if (!browser) return;
    const setOnline = () => {
      online = navigator.onLine;
      if (online) offlineEditMessage = '';
    };
    setOnline();
    addEventListener('online', setOnline);
    addEventListener('offline', setOnline);
    return () => {
      removeEventListener('online', setOnline);
      removeEventListener('offline', setOnline);
    };
  });

  function offlineEditGuard(node: HTMLElement) {
    const onSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if ((form.method || 'get').toLowerCase() === 'get') return;
      if (navigator.onLine) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      online = false;
      offlineEditMessage = "You're offline. Gig edits need a connection, so reconnect before changing the set list.";
    };
    node.addEventListener('submit', onSubmit, { capture: true });
    return {
      destroy() {
        node.removeEventListener('submit', onSubmit, { capture: true });
      },
    };
  }

  // --- Info editing ---------------------------------------------------------
  let editing = $state(false);
  let locationLatitude = $state<number | null>(null);
  let locationLongitude = $state<number | null>(null);
  let loadedGigLocation = $state('');
  $effect(() => {
    if (loadedGigLocation === gig.id) return;
    loadedGigLocation = gig.id;
    locationLatitude = gig.location?.latitude ?? null;
    locationLongitude = gig.location?.longitude ?? null;
  });
  const gigLocationPin = $derived<GigMapLocation[]>(
    locationLatitude == null || locationLongitude == null
      ? []
      : [{
          name: gig.location?.name || gig.name,
          date: gig.date,
          address: gig.location?.address ?? '',
          latitude: locationLatitude,
          longitude: locationLongitude,
        }]
  );
  const displayGigLocation = $derived.by((): GigMapLocation[] => {
    const location = gig.location;
    if (!location) return [];
    const point = isMapCoordinate(location.latitude, location.longitude)
      ? { latitude: location.latitude!, longitude: location.longitude! }
      : inferGigCoordinates(location.name ?? null, location.address ?? null);
    if (!point) return [];
    return [{
      name: location.name || gig.name,
      date: gig.date,
      address: location.address || location.name || gig.name,
      ...point,
    }];
  });
  function placeGig(latitude: number, longitude: number): void {
    locationLatitude = Number(latitude.toFixed(6));
    locationLongitude = Number(longitude.toFixed(6));
  }
  // Which set's name is being edited inline (null = none).
  let renamingSet = $state<string | null>(null);

  // --- Add to my calendar ---------------------------------------------------
  // A per-gig, one-time copy (the /shows feed is the auto-updating subscription).
  // The .ics is built client-side and offered as a download, so the band-only
  // call notes go straight into the member's calendar without touching a server.
  const googleCalUrl = $derived(googleEventUrl(gig, { origin: page.url.origin }));

  function downloadGigIcs() {
    const body = gigCalendar(gig, { origin: page.url.origin, stamp: new Date() });
    const blob = new Blob([body], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `MBBB - ${gig.name}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke on the next tick, not synchronously: the download is asynchronous,
    // and freeing the object URL before the browser has read the blob cancels it
    // outright (seen in headless Chromium, and a latent risk in real browsers).
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  // Resolve a song's printable chart in the chosen instrument/format.
  function scoreFor(slug: string) {
    const tune = bySlug.get(slug);
    return tune ? activeScore(tune, instrument, format, null) : null;
  }

  // Every (resolvable) chart across the gig, de-duplicated by sha, for the
  // "Download all" list. A true single-zip is deferred (no zip dependency).
  const downloads = $derived.by(() => {
    const seen = new Set<string>();
    const out: { slug: string; title: string; sha: string; label: string }[] = [];
    for (const set of gig.sets) {
      for (const slug of set.songSlugs) {
        const sc = scoreFor(slug);
        if (sc && !seen.has(sc.sha)) {
          seen.add(sc.sha);
          out.push({ slug, title: titleOf(slug), sha: sc.sha, label: sc.label });
        }
      }
    }
    return out;
  });

  // Inputs for the offline-download control: the resolved chart hashes plus
  // human labels for the chosen instrument/format.
  // Each part's "read as" transpositions (alto sax for trumpet) come along, so
  // a player filling in can switch to one in Perform without a connection.
  const offlineShas = $derived.by(() => {
    const out = downloads.map((d) => d.sha);
    for (const d of downloads) {
      const tune = bySlug.get(d.slug);
      const part = tune?.parts.find((p) => p.sha256 === d.sha) ?? null;
      if (tune) for (const x of transpositionsFor(tune, part, format)) if (!out.includes(x.sha256)) out.push(x.sha256);
    }
    return out;
  });

  // Every recording across the gig (de-duped) so offline practice has playback.
  // Audio isn't instrument-specific, so this is independent of the chosen part.
  const offlineAudioShas = $derived.by(() => {
    const seen = new Set<string>();
    for (const set of gig.sets) {
      for (const slug of set.songSlugs) {
        for (const a of bySlug.get(slug)?.audio ?? []) seen.add(a.sha256);
      }
    }
    return [...seen];
  });
  const instLabel = $derived(
    instrumentDisplay(
      catalog.instruments.find((i) => i.slug === instrument)?.label ?? instrument,
      catalog.instruments.find((i) => i.slug === instrument)?.key ?? null
    )
  );
  const fmtLabel = $derived(format === 'lyre' ? 'Lyre' : 'Letter');

  // --- Combined-PDF download box -------------------------------------------
  // The box carries its own Instrument + Format pickers so a player can build a
  // packet for a different instrument/format without disturbing their global
  // (header) choice. They default to the global selection until changed.
  let dlInstrument = $state<string | null>(null);
  let dlFormat = $state<PrintFormat | null>(null);
  const packetInstrument = $derived(dlInstrument ?? instrument);
  const packetFormat = $derived(dlFormat ?? format);

  const packetInstLabel = $derived(
    instrumentDisplay(
      catalog.instruments.find((i) => i.slug === packetInstrument)?.label ?? packetInstrument,
      catalog.instruments.find((i) => i.slug === packetInstrument)?.key ?? null
    )
  );

  // Save-name for the combined PDF.
  const packetFileName = $derived(
    `MBBB - ${gig.name} - ${packetInstLabel} (${packetFormat === 'lyre' ? 'Lyre' : 'Letter'}).pdf`
  );

  // iOS (incl. iPadOS, which reports as MacIntel with touch) ignores both the
  // server's Content-Disposition: attachment and the anchor's `download` for
  // PDFs — it previews them inline in the PWA window, a dead-end. Detect Apple
  // touch devices so we can route their download through the share sheet instead.
  function isAppleTouch(): boolean {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent;
    return /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  let downloading = $state(false);

  // On Apple touch devices, fetch the packet and hand it to the share sheet
  // (Save to Files / Mail / AirDrop) instead of letting Safari open it inline.
  // Everywhere else we let the native <a download> do its job (no preventDefault).
  async function downloadPacket(e: MouseEvent) {
    if (!isAppleTouch()) return;
    e.preventDefault();
    if (downloading) return;
    downloading = true;
    try {
      const res = await fetch(packetHref);
      if (!res.ok) throw new Error(`packet ${res.status}`);
      const file = new File([await res.blob()], packetFileName, { type: 'application/pdf' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: packetFileName });
      } else {
        // Older iOS without file sharing — at least give them the PDF.
        window.location.href = packetHref;
      }
    } catch (err) {
      // A user-cancelled share sheet is not an error; anything else falls back
      // to opening the packet so the player still gets it.
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        window.location.href = packetHref;
      }
    } finally {
      downloading = false;
    }
  }

  // The packet, one row per song (in set order, a song shared across sets shown
  // once), each carrying every matching part for the box's chosen instrument/
  // format. Songs with no chart in that instrument/format are dropped — they
  // can't be downloaded anyway. Drives the per-song checkbox list below.
  // A song resolves to EITHER a list of instrument parts OR a single full score
  // (an undifferentiated combined PDF). Parts get a part picker; a full score
  // gets a per-page picker so a player can pull just one page out of the score.
  interface PacketSong {
    slug: string;
    title: string;
    parts: { sha: string; label: string }[];
    score: { sha: string; label: string } | null;
  }
  const packetSongs = $derived.by(() => {
    const seen = new Set<string>();
    const out: PacketSong[] = [];
    for (const set of gig.sets) {
      for (const slug of set.songSlugs) {
        if (seen.has(slug)) continue;
        const tune = bySlug.get(slug);
        const list = tune ? activePdfs(tune, packetInstrument, packetFormat) : [];
        if (list.length === 0) continue;
        seen.add(slug);
        const asScore = list.length === 1 && list[0].isScore;
        out.push({
          slug,
          title: titleOf(slug),
          parts: asScore ? [] : list.map((sc) => ({ sha: sc.sha, label: sc.label })),
          score: asScore ? { sha: list[0].sha, label: list[0].label } : null,
        });
      }
    }
    return out;
  });

  // Page counts for full scores, fetched lazily (immutable per content hash, so
  // cached forever server-side). The download box is online-only; a failed fetch
  // just leaves a score without a per-page choice. `requestedPages` is a plain
  // Set (not reactive) so the effect never re-fires on its own writes.
  const requestedPages = new Set<string>();
  let pageCounts = $state<Record<string, number>>({});
  $effect(() => {
    for (const s of packetSongs) {
      const sha = s.score?.sha;
      if (!sha || requestedPages.has(sha)) continue;
      requestedPages.add(sha);
      fetch(`/render/${sha}/info`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && typeof d.pages === 'number') pageCounts[sha] = d.pages;
        })
        .catch(() => {});
    }
  });

  // Per-song customization — we track only deviations from the default (every
  // song, all parts/pages): unchecked songs, single-part pins, single-page pins.
  // State is by slug, so it survives instrument/format changes; every pin is
  // re-validated where it's used, so a stale value just falls back to "All".
  let omitSlugs = $state<Record<string, boolean>>({});
  let partPick = $state<Record<string, string>>({});
  let pagePick = $state<Record<string, string>>({});
  // The effective part choice for a parts song: a valid pinned sha, else 'all'.
  function pickFor(song: PacketSong): string {
    const p = partPick[song.slug];
    return p && song.parts.some((x) => x.sha === p) ? p : 'all';
  }
  // The effective page choice for a full-score song: a valid 1-based page, else 'all'.
  function pageFor(song: PacketSong): string {
    const n = pageCounts[song.score?.sha ?? ''] ?? 0;
    const p = pagePick[song.slug];
    const num = p ? Number(p) : NaN;
    return Number.isInteger(num) && num >= 1 && num <= n ? p : 'all';
  }

  const hasSongs = $derived(gig.sets.some((s) => s.songSlugs.length > 0));

  // How many charts the current selection will merge — mirrors the server's
  // set-order, sha-deduped assembly so the button count matches the PDF. A full
  // score counts as one chart whether all pages or a single page are kept.
  const packetCount = $derived.by(() => {
    const seen = new Set<string>();
    for (const s of packetSongs) {
      if (omitSlugs[s.slug]) continue;
      if (s.score) {
        seen.add(s.score.sha);
        continue;
      }
      const pin = pickFor(s);
      for (const p of s.parts) {
        if (pin !== 'all' && p.sha !== pin) continue;
        seen.add(p.sha);
      }
    }
    return seen.size;
  });

  // Encode only deviations onto the existing GET link, so the default packet URL
  // is unchanged and customized ones stay short: omit=slug,slug, part=slug:sha,
  // page=slug:N.
  const packetHref = $derived.by(() => {
    const base = `/gigs/${page.params.id}/packet?instrument=${encodeURIComponent(
      packetInstrument
    )}&format=${packetFormat}`;
    const omit: string[] = [];
    let pins = '';
    for (const s of packetSongs) {
      if (omitSlugs[s.slug]) {
        omit.push(s.slug);
        continue;
      }
      if (s.score) {
        const pg = pageFor(s);
        if (pg !== 'all') pins += `&page=${encodeURIComponent(`${s.slug}:${pg}`)}`;
        continue;
      }
      const pin = pickFor(s);
      if (pin !== 'all') pins += `&part=${encodeURIComponent(`${s.slug}:${pin}`)}`;
    }
    return base + (omit.length ? `&omit=${omit.map(encodeURIComponent).join(',')}` : '') + pins;
  });

  // --- Perform-set mode -----------------------------------------------------
  // Driven by the URL (?perform=<setId>&i=<index>) so it's refresh-safe and the
  // browser Back button steps out. We chain through a set's songs, paging each
  // score with the shared PdfPager, then advancing to the next song.
  type PerformMode = 'practice' | 'performance';
  interface PerformRunState {
    setId: string;
    index: number;
    mode: PerformMode;
  }
  type GigPageState = App.PageState & { performRun?: PerformRunState };

  const params = $derived(page.url.searchParams);
  const performRun = $derived((page.state as GigPageState).performRun);
  const performSetId = $derived(performRun?.setId ?? params.get('perform'));
  const performSet = $derived<GigSet | null>(
    performSetId ? gig.sets.find((s) => s.id === performSetId) ?? null : null
  );
  const iParam = $derived(performRun ? String(performRun.index) : params.get('i'));
  const performIndex = $derived(iParam && /^\d+$/.test(iParam) ? Number(iParam) : 0);
  // The full set list, in order. We keep songs with no chart in the chosen part/
  // format rather than dropping them — a player needs to see every song in the
  // set, and switching part/format must never change the count or your position
  // (a missing chart shows a placeholder, not a gap).
  const performSongs = $derived(performSet ? performSet.songSlugs : []);
  const clampedIndex = $derived(
    Math.min(Math.max(0, performIndex), Math.max(0, performSongs.length - 1))
  );
  const performSlug = $derived(performSongs[clampedIndex] ?? null);
  const performTune = $derived(performSlug ? bySlug.get(performSlug) ?? null : null);

  // Perform-mode Part + Format pickers. Instrument stays the player's global
  // choice (they're playing their instrument); here they only pick which part of
  // it and the print format. The exact part sha lets same-number alternates
  // switch within the current song; the part number still carries song-to-song.
  let performPart = $state<number | null>(null);
  let performPartSha = $state<string | null>(null);
  const performParts = $derived(performTune ? partsForFormat(performTune, instrument, format, { withOlder: true }) : []);
  const performPartOptions = $derived(
    performParts.map((part) => ({
      value: part.sha256,
      label: partShortLabel(part, performParts)
    }))
  );
  const performChoiceKey = $derived(preferenceKey(page.data.user?.email ?? '', performTune?.slug ?? '', instrument, format));
  const performScore = $derived(
    performTune ? activeScoreForRun(performTune, instrument, format, $partChoices[performChoiceKey] ?? performPartSha, performPart) : null
  );
  // The part being practised, for "boosted" / "minus" practice mixes of it.
  const performPracticePart = $derived.by(() => {
    const p = performParts.find((x) => x.sha256 === performScore?.sha);
    return { instrumentSlug: p?.instrumentSlug ?? instrument, partNumber: p?.partNumber ?? performPart ?? null };
  });
  const performing = $derived(Boolean(performSet && performSongs.length > 0));

  // Practice vs performance run (mirrors the score overlay). Practice keeps the
  // same set chaining and tap-paging but adds the compact one-line player for
  // the current song so you can rehearse a set with audio + count-in.
  const performMode = $derived<PerformMode>(
    performRun?.mode ?? (params.get('mode') === 'practice' ? 'practice' : 'performance')
  );
  const isPractice = $derived(performMode === 'practice');

  // The practice player (part/recording pickers + transport) is the shared
  // PracticePlayer component, fed the current song's tune.

  function setPerformPart(sha: string) {
    if (performParts.some((p) => p.sha256 === sha)) partChoices.update((choices) => ({ ...choices, [performChoiceKey]: sha }));
    performPartSha = sha || null;
    performPart = performParts.find((p) => p.sha256 === sha)?.partNumber ?? null;
  }
  function setPerformFormat(value: PrintFormat) {
    printFormat.set(value);
  }

  function currentSearch(): URLSearchParams {
    return new URLSearchParams(browser ? window.location.search : page.url.search);
  }

  function searchUrl(p: URLSearchParams): string {
    const qs = p.toString();
    return qs ? `?${qs}` : page.url.pathname;
  }

  function stateWith(run: PerformRunState | null): App.PageState {
    const next: GigPageState = { ...(page.state as GigPageState) };
    if (run) next.performRun = run;
    else delete next.performRun;
    return next;
  }

  function startSet(setId: string, mode: PerformMode) {
    const p = currentSearch();
    p.set('perform', setId);
    p.set('i', '0');
    if (mode === 'practice') p.set('mode', 'practice');
    else p.delete('mode');
    pushState(searchUrl(p), stateWith({ setId, index: 0, mode }));
  }

  function gotoIndex(i: number) {
    if (!performSetId) return;
    const p = currentSearch();
    const nextIndex = Math.min(Math.max(0, i), Math.max(0, performSongs.length - 1));
    p.set('perform', performSetId);
    p.set('i', String(nextIndex));
    if (performMode === 'practice') p.set('mode', 'practice');
    else p.delete('mode');
    replaceState(searchUrl(p), stateWith({ setId: performSetId, index: nextIndex, mode: performMode }));
  }
  function prevSong() {
    if (clampedIndex > 0) gotoIndex(clampedIndex - 1);
  }
  function nextSong() {
    if (clampedIndex < performSongs.length - 1) gotoIndex(clampedIndex + 1);
  }
  function donePerform() {
    const p = currentSearch();
    p.delete('perform');
    p.delete('i');
    p.delete('mode');
    replaceState(searchUrl(p), stateWith(null));
  }

  function onKey(e: KeyboardEvent) {
    if (!performing) return;
    if (e.key === 'Escape') donePerform();
  }
</script>

<svelte:window onkeydown={onKey} />

{#if performing && performSet}
  <!-- Dark full-screen perform-set overlay, mirroring ScoreOverlay's immersive
       modes. The back arrow (top-left) is the single, consistent exit to the
       packet; Practice adds a one-line player, Perform stays chrome-light. -->
  <div class="overlay">
    {#if isPractice}
      <!-- Practice run: one clean top bar, matching the single-song practice
           layout. The compact player stretches to fill, so the set navigation
           sits flush right with Next song pinned at the very end. -->
      <div class="practice-bar">
        <button class="exit" onclick={donePerform} aria-label="Back to packet" title="Back to packet">←</button>
        <span class="pos">{clampedIndex + 1}/{performSongs.length}</span>
        <PracticePlayer
          tune={performTune}
          partOptions={performPartOptions}
          selectedPart={performScore?.sha ?? ''}
          practicePart={performPracticePart}
          onPartChange={setPerformPart}
        />
        <button class="ghost nav" onclick={prevSong} disabled={clampedIndex <= 0} aria-label="Previous song" title="Previous song">‹</button>
        <button class="ghost nav" onclick={nextSong} disabled={clampedIndex >= performSongs.length - 1}>Next song ›</button>
      </div>
    {:else}
      <!-- Perform: the back arrow + current title sit in a solid pill (top-left)
           so they stay visible over a white score page; it's the single exit to
           the packet. A floating cluster (top-right) holds Part/Format and song
           nav. -->
      <div class="perform-corner">
        <button class="exit" onclick={donePerform} aria-label="Back to packet" title="Back to packet">←</button>
        <span class="now-playing">
          <span class="run-mode">{performSet.name || 'Set'}</span>
          {performSlug ? titleOf(performSlug) : ''}
        </span>
      </div>
      <div class="floating">
        <span class="pos">{clampedIndex + 1}/{performSongs.length}</span>
        {#if performParts.length > 1}
          <label class="sel">
            <span class="eyebrow">Part</span>
            <select value={performScore?.sha ?? ''} onchange={(e) => setPerformPart(e.currentTarget.value)}>
              {#each performParts as p (p.sha256)}
                <option value={p.sha256}>{partOptionLabel(p, performParts)}</option>
              {/each}
            </select>
          </label>
        {/if}
        <label class="sel">
          <span class="eyebrow">Format</span>
          <select value={format} onchange={(e) => setPerformFormat(e.currentTarget.value as PrintFormat)}>
            <option value="letter">Letter</option>
            <option value="lyre">Lyre</option>
          </select>
        </label>
        <button class="ghost nav" onclick={prevSong} disabled={clampedIndex <= 0} aria-label="Previous song" title="Previous song">‹</button>
        <button class="ghost nav" onclick={nextSong} disabled={clampedIndex >= performSongs.length - 1}>Next song ›</button>
      </div>
    {/if}
    <div class="stage">
      {#if performScore}
        {#key performScore.sha}
          <PdfPager
            sha={performScore.sha}
            title={`${performSlug ? titleOf(performSlug) : ''} — ${performScore.label}`}
            tap={true}
            openHref={openUrl(performScore.sha)}
            {...performScore.isScore
              ? { instrument, partPages: performScore.partPages }
              : {}}
          />
        {/key}
      {:else}
        <div class="no-chart">
          <p>No {instLabel} chart for “{performSlug ? titleOf(performSlug) : ''}”{format === 'lyre' ? ' in Lyre' : ''}.</p>
          <p class="hint">Switch your instrument or format to find a chart for this song.</p>
        </div>
      {/if}
    </div>
  </div>
{/if}

<section class="detail" class:hidden={performing} use:offlineEditGuard>
  <div class="top-links">
    <a class="back" href="/gigs">← All gigs</a>
    {#if page.data.sheetLink}
      <a class="back" href={page.data.sheetLink} target="_blank" rel="noopener">Gig Sheet ↗</a>
    {/if}
  </div>

  <header class="head">
    <div>
      <p class="kicker">Gig Packet</p>
      <h2 class:canceled={gig.canceled}>
        {gig.name}
        {#if gig.canceled}<span class="cancel-badge">Canceled</span>{/if}
        {#if gig.importedFrom === 'gig-sheet'}<span class="import-badge">Imported from Gig sheet</span>{/if}
      </h2>
    </div>
    {#if canEdit}
      <div class="editor-actions">
        <form method="POST" action="?/duplicateGig" use:enhance>
          <button type="submit" class="edit">Duplicate packet</button>
        </form>
        <button class="edit" onclick={() => (editing = !editing)}>
          {editing ? 'Done editing' : 'Edit info'}
        </button>
      </div>
    {/if}
  </header>

  {#if offlineEditMessage}
    <p class="offline-edit" role="status" aria-live="polite">{offlineEditMessage}</p>
  {:else if canEdit && !online}
    <p class="offline-edit" role="status" aria-live="polite">
      You're offline. Gig edits need a connection.
    </p>
  {/if}

  {#if editing && canEdit}
    <!-- Info editor. Up to a few time slots, plus location + notes. -->
    <form
      class="info-form"
      method="POST"
      action="?/updateInfo"
      use:enhance={() => async ({ update, result }) => {
        await update({ reset: false });
        if (result.type === 'success') markSelfMutation();
        editing = false;
      }}
    >
      <label class="field">
        <span>Name</span>
        <input name="name" value={gig.name} required />
      </label>
      <label class="field">
        <span>Date</span>
        <input type="date" name="date" value={gig.date} />
      </label>

      <label class="field">
        <span>Call time <span class="tag private">Band only</span></span>
        <input type="time" name="callTime" value={gig.callTime ?? ''} />
        <span class="hint">
          When the band needs to be there — ahead of the listed performance times below.
        </span>
      </label>

      <fieldset class="times">
        <legend>Times</legend>
        <p class="hint">Add a start (and optional end) for each playing slot.</p>
        {#each [0, 1, 2] as i (i)}
          <div class="time-row">
            <input type="time" name="start" value={gig.times?.[i]?.start ?? ''} aria-label="Start" />
            <span>to</span>
            <input type="time" name="end" value={gig.times?.[i]?.end ?? ''} aria-label="End" />
          </div>
        {/each}
      </fieldset>

      <label class="field">
        <span>Location name</span>
        <input name="locationName" value={gig.location?.name ?? ''} />
      </label>
      <label class="field">
        <span>Address</span>
        <input name="locationAddress" value={gig.location?.address ?? ''} />
      </label>
      <fieldset class="location-pin">
        <legend>Venue map pin</legend>
        <input type="hidden" name="locationLatitude" value={locationLatitude ?? ''} />
        <input type="hidden" name="locationLongitude" value={locationLongitude ?? ''} />
        <p class="hint">Zoom and tap the map at the venue so it appears precisely on the member car-pool map.</p>
        <div class="location-map">
          <MemberMapCanvas members={[]} gigs={gigLocationPin} picker onPick={placeGig} />
        </div>
        {#if locationLatitude != null && locationLongitude != null}
          <button type="button" class="ghost-btn clear-location" onclick={() => {
            locationLatitude = null;
            locationLongitude = null;
          }}>Remove venue pin</button>
        {/if}
      </fieldset>
      <label class="field">
        <span>Notes <span class="tag private">Band only</span></span>
        <textarea name="notes" rows="4">{gig.notes ?? ''}</textarea>
        <span class="hint">Parking, the contact's number, pay. Never leaves the app.</span>
      </label>

      <label class="field">
        <span>Public blurb <span class="tag public">Public</span></span>
        <textarea name="publicNotes" rows="3">{gig.publicNotes ?? ''}</textarea>
        <span class="hint">
          Shown to anyone on the <a href="/shows">public shows page</a> and in the calendar feed.
        </span>
      </label>

      <label class="field">
        <span>Host's event page <span class="tag public">Public</span></span>
        <input name="eventUrl" type="url" inputmode="url" value={gig.eventUrl ?? ''} />
        <span class="hint">
          The organizer's own page for the whole event — full schedule, tickets, parking. Linked
          from the shows page and the calendar entry.
        </span>
      </label>

      <!-- The hasX markers let the server tell "unchecked" apart from "this form
           didn't have the checkbox" (a stale cached bundle) — see updateInfo. -->
      <label class="check">
        <input type="hidden" name="hasCanceled" value="1" />
        <input type="checkbox" name="canceled" checked={gig.canceled ?? false} />
        <span>Canceled — keep in the list but mark this gig as not happening</span>
      </label>

      <label class="check">
        <input type="hidden" name="hasHidden" value="1" />
        <input type="checkbox" name="hidden" checked={gig.hidden ?? false} />
        <span>Hide from the public shows page — a private party or corporate booking</span>
      </label>

      <div class="form-actions">
        <button type="submit" class="primary-btn">Save</button>
        <button type="button" class="ghost-btn" onclick={() => (editing = false)}>Cancel</button>
      </div>
    </form>
  {:else}
    <!-- Read-only info. -->
    <div class="info" class:has-map={displayGigLocation.length > 0}>
      <div class="info-copy">
        <p class="when">{formatGigDate(gig.date)}</p>
        {#if gig.callTime}
          <p class="call-time">Call time {formatGigTime(gig.callTime)}</p>
        {/if}
        {#if gig.times?.length}
          <ul class="time-list">
            {#each gig.times as t, i (i)}
              <li>{formatGigTimeRange(t)}</li>
            {/each}
          </ul>
        {/if}
        {#if gig.location}
          <p class="loc">
            {#if gig.location.name}<strong>{gig.location.name}</strong>{/if}
            {#if gig.location.address}
              <span class="addr">{gig.location.address}</span>
              <a class="maps" href={mapsUrl(gig.location.address)} target="_blank" rel="noopener">
                Open in Google Maps ↗
              </a>
            {/if}
          </p>
        {/if}
        {#if gig.notes}<p class="notes">{gig.notes}</p>{/if}
        {#if gig.publicNotes}
          <p class="public-notes"><span class="tag public">Public</span> {gig.publicNotes}</p>
        {/if}
        {#if gig.eventUrl}
          <p class="event-url">
            <a href={gig.eventUrl} target="_blank" rel="noopener">{urlHost(gig.eventUrl)} ↗</a>
            <span class="event-url-label">event page</span>
          </p>
        {/if}
        {#if isValidDate(gig.date)}
          <div class="add-cal">
            <span class="add-cal-label">Add to my calendar:</span>
            <a class="cal-btn" href={googleCalUrl} target="_blank" rel="noopener">Google Calendar</a>
            <button type="button" class="cal-btn" onclick={downloadGigIcs}>
              Apple / Outlook (.ics)
            </button>
          </div>
        {/if}
        <p class="public-link">
          {#if gig.hidden}
            <span class="tag private">Hidden</span> Not listed publicly.
          {:else}
            Listed on the <a href="/shows">public shows page</a>.
          {/if}
        </p>
      </div>
      {#if displayGigLocation.length}
        <div class="gig-map">
          <MemberMapCanvas members={[]} gigs={displayGigLocation} compact focusLocations highlightLocations />
        </div>
      {/if}
    </div>
  {/if}

  <!-- Attendance / RSVP -->
  {#snippet attendee(a: Attendee)}
    <li class="attendee">
      <span class="att-inst" title={a.instrumentSlug ? instrumentLabel(a.instrumentSlug) ?? '' : ''}>
        {#if instrumentHasImage(a.instrumentSlug)}
          <img src={instrumentImageSrc(a.instrumentSlug)} alt="" />
        {:else}
          <span class="att-glyph" aria-hidden="true">{instrumentGlyph(a.instrumentSlug)}</span>
        {/if}
      </span>
      <img class="att-avatar" src={avatarUrl(a)} alt="" loading="lazy" />
      <span class="att-name">{a.name}</span>
      {#if a.sheetConflict}
        <!-- Tappable as well as hoverable: tablets have no hover. -->
        <button type="button" class="sheet-conflict" title={a.sheetConflict} aria-expanded={openConflict === a.email}
          onclick={() => (openConflict = openConflict === a.email ? null : a.email)}>⚠ Gig Sheet Conflict</button>
        {#if openConflict === a.email}<span class="conflict-why" role="note">{a.sheetConflict}</span>{/if}
      {/if}
      {#if canEdit}
        <form class="att-edit" method="POST" action="?/rsvp" use:enhance={selfEdit}>
          <input type="hidden" name="email" value={a.email} />
          <select
            name="status"
            aria-label={`Change ${a.name}'s reply`}
            onchange={(e) => e.currentTarget.form?.requestSubmit()}
          >
            <option value="yes" selected={a.status === 'yes'}>Yes</option>
            <option value="maybe" selected={a.status === 'maybe'}>Maybe</option>
            <option value="no" selected={a.status === 'no'}>No</option>
            <option value="">Clear</option>
          </select>
        </form>
      {/if}
    </li>
  {/snippet}

  {#if rsvp}
    <div class="attendance">
      <h3>Attendance</h3>

      {#if !gig.canceled}
        <div class="my-rsvp">
          <span class="my-rsvp-label">Your RSVP:</span>
          <div class="rsvp-buttons">
            {#each RSVP_CHOICES as s (s)}
              <form method="POST" action="?/rsvp" use:enhance={selfEdit}>
                <input type="hidden" name="status" value={s} />
                <button
                  type="submit"
                  class="rsvp-btn {s}"
                  class:active={myStatus === s}
                  aria-pressed={myStatus === s}
                >{rsvpLabel(s)}</button>
              </form>
            {/each}
            {#if myStatus}
              <form method="POST" action="?/rsvp" use:enhance={selfEdit}>
                <input type="hidden" name="status" value="" />
                <button type="submit" class="rsvp-clear">Clear</button>
              </form>
            {/if}
          </div>
        </div>
      {/if}

      {#if hasReplies}
        {#if rsvp.yes.length}
          <div class="att-group">
            <h4>Confirmed Attendees <span class="att-count">{rsvp.yes.length}</span></h4>
            <ul class="att-list">{#each rsvp.yes as a (a.email)}{@render attendee(a)}{/each}</ul>
          </div>
        {/if}
        {#if rsvp.maybe.length}
          <div class="att-group">
            <h4>Maybe <span class="att-count">{rsvp.maybe.length}</span></h4>
            <ul class="att-list">{#each rsvp.maybe as a (a.email)}{@render attendee(a)}{/each}</ul>
          </div>
        {/if}
        {#if rsvp.no.length}
          <div class="att-group">
            <h4>Can't make it <span class="att-count">{rsvp.no.length}</span></h4>
            <ul class="att-list">{#each rsvp.no as a (a.email)}{@render attendee(a)}{/each}</ul>
          </div>
        {/if}
      {:else}
        <p class="att-empty">No replies yet.</p>
      {/if}

      {#if canEdit && rsvp.notReplied.length > 0}
        <form class="add-attendee" method="POST" action="?/rsvp" use:enhance={selfEdit}>
          <select name="email" aria-label="Add a member" required>
            <option value="">Add a member…</option>
            {#each rsvp.notReplied as m (m.email)}
              <option value={m.email}>{m.name}</option>
            {/each}
          </select>
          <select name="status" aria-label="Their reply">
            <option value="yes">Yes</option>
            <option value="maybe">Maybe</option>
            <option value="no">No</option>
          </select>
          <button type="submit" class="add-btn">Add</button>
        </form>
      {/if}
    </div>
  {/if}

  <!-- Setlists -->
  <div class="sets">
    {#each gig.sets as set, si (set.id)}
      <div class="set">
        <header class="set-head">
          {#if canEdit && renamingSet === set.id}
            <form
              class="rename-set"
              method="POST"
              action="?/renameSet"
              use:enhance={() => async ({ update, result }) => {
                await update({ reset: false });
                if (result.type === 'success') markSelfMutation();
                renamingSet = null;
              }}
            >
              <input type="hidden" name="setId" value={set.id} />
              <input
                name="name"
                value={set.name ?? ''}
                placeholder={`Set ${si + 1}`}
                aria-label="Set name"
              />
              <button type="submit" class="add-btn">Save</button>
              <button type="button" class="ghost-btn" onclick={() => (renamingSet = null)}>
                Cancel
              </button>
            </form>
          {:else}
            <div class="set-title">
              <h3>{set.name || `Set ${si + 1}`}</h3>
              {#if canEdit}
                <button
                  type="button"
                  class="icon"
                  title="Rename set"
                  aria-label="Rename set"
                  onclick={() => (renamingSet = set.id)}>✎</button
                >
              {/if}
            </div>
          {/if}
          <div class="set-actions">
            {#if set.songSlugs.some((slug) => scoreFor(slug))}
              <button class="practice-set" onclick={() => startSet(set.id, 'practice')}>✎ Practice set</button>
              <button class="perform" onclick={() => startSet(set.id, 'performance')}>▶ Perform set</button>
            {/if}
            {#if canEdit && gig.sets.length > 1}
              <form
                method="POST"
                action="?/removeSet"
                use:enhance={selfEdit}
              >
                <input type="hidden" name="setId" value={set.id} />
                <button class="danger-link" type="submit">Remove set</button>
              </form>
            {/if}
          </div>
        </header>

        {#if set.songSlugs.length === 0}
          <p class="empty-set">No songs yet.</p>
        {:else}
          <ol class="songs">
            {#each set.songSlugs as slug, i (slug)}
              {@const sc = scoreFor(slug)}
              <li>
                <a class="song-title" href={scoreSearch({ song: slug, instrument, format })}>
                  {titleOf(slug)}
                </a>
                <span class="song-tools">
                  {#if sc}
                    <a class="dl" href={viewHref(sc.sha, sc.label)} title={sc.label}>
                      Chart ↓
                    </a>
                  {:else}
                    <span class="no-chart">no chart for this instrument</span>
                  {/if}
                  {#if canEdit}
                    <form method="POST" action="?/moveSong" use:enhance={selfEdit}>
                      <input type="hidden" name="setId" value={set.id} />
                      <input type="hidden" name="slug" value={slug} />
                      <input type="hidden" name="dir" value="up" />
                      <button type="submit" class="icon" disabled={i === 0} aria-label="Move up">↑</button>
                    </form>
                    <form method="POST" action="?/moveSong" use:enhance={selfEdit}>
                      <input type="hidden" name="setId" value={set.id} />
                      <input type="hidden" name="slug" value={slug} />
                      <input type="hidden" name="dir" value="down" />
                      <button
                        type="submit"
                        class="icon"
                        disabled={i === set.songSlugs.length - 1}
                        aria-label="Move down">↓</button
                      >
                    </form>
                    <form method="POST" action="?/removeSong" use:enhance={selfEdit}>
                      <input type="hidden" name="setId" value={set.id} />
                      <input type="hidden" name="slug" value={slug} />
                      <button type="submit" class="icon danger" aria-label="Remove">×</button>
                    </form>
                  {/if}
                </span>
              </li>
            {/each}
          </ol>
        {/if}

        {#if canEdit}
          <form class="add-song" method="POST" action="?/addSong" use:enhance={selfEdit}>
            <input type="hidden" name="setId" value={set.id} />
            <select name="slug" aria-label="Add a song">
              <option value="">Add a song…</option>
              {#each addable as t (t.slug)}
                <option value={t.slug}>{t.title} · {t.status}</option>
              {/each}
            </select>
            <button type="submit" class="add-btn">Add</button>
          </form>
          {#if importSources.length > 0}
            <form class="add-song" method="POST" action="?/importSet" use:enhance={selfEdit}>
              <input type="hidden" name="setId" value={set.id} />
              <select name="source" aria-label="Import a set from another gig">
                <option value="">Import a set from another gig…</option>
                {#each importSources as g (g.id)}
                  <optgroup label="{g.name} · {formatGigDate(g.date)}">
                    {#each g.sets as s (s.id)}
                      <option value="{g.id}:{s.id}">{s.name} ({s.count} songs)</option>
                    {/each}
                  </optgroup>
                {/each}
              </select>
              <button type="submit" class="add-btn">Import</button>
            </form>
          {/if}
        {/if}
      </div>
    {/each}

    {#if canEdit}
      <form class="add-set" method="POST" action="?/addSet" use:enhance={selfEdit}>
        <input name="name" placeholder="New set name (optional)" />
        <button type="submit" class="add-btn">+ Add set</button>
      </form>
    {/if}
  </div>

  <!-- Offline access -->
  <OfflineGigButton
    gigId={page.params.id ?? ''}
    title={gig.name}
    {instrument}
    {format}
    instrumentLabel={instLabel}
    formatLabel={fmtLabel}
    shas={offlineShas}
    audioShas={offlineAudioShas}
  />

  <!-- Downloads -->
  {#if hasSongs}
    <div class="downloads">
      <h3>Download charts</h3>
      <p class="hint">
        Pick the instrument and format for this packet — defaults to your current
        choice and doesn't change it. Uncheck songs, or pin one to a single part,
        to leave charts out of the PDF.
      </p>

      <div class="dl-pickers">
        <label class="dl-pick">
          <span>Instrument</span>
          <select value={packetInstrument} onchange={(e) => (dlInstrument = e.currentTarget.value)}>
            {#each catalog.instruments as inst (inst.slug)}
              <option value={inst.slug}>{instrumentDisplay(inst.label, inst.key)}</option>
            {/each}
          </select>
        </label>
        <label class="dl-pick">
          <span>Format</span>
          <select
            value={packetFormat}
            onchange={(e) => (dlFormat = e.currentTarget.value as PrintFormat)}
          >
            <option value="letter">Letter</option>
            <option value="lyre">Lyre</option>
          </select>
        </label>
      </div>

      {#if packetSongs.length > 0}
        {#if packetCount > 0}
          <a
            class="packet-btn"
            class:busy={downloading}
            href={packetHref}
            download={packetFileName}
            onclick={downloadPacket}
            aria-busy={downloading}
          >
            {#if downloading}
              ⏳ Preparing…
            {:else}
              ⬇ Download as one PDF ({packetCount} chart{packetCount === 1 ? '' : 's'})
            {/if}
          </a>
        {:else}
          <span class="packet-btn disabled" aria-disabled="true">⬇ No songs selected</span>
        {/if}
        <ul class="dl-list">
          {#each packetSongs as s (s.slug)}
            {@const included = !omitSlugs[s.slug]}
            {@const picked = pickFor(s)}
            {@const pages = s.score ? pageCounts[s.score.sha] ?? 0 : 0}
            {@const openSha = s.score ? s.score.sha : picked === 'all' ? s.parts[0].sha : picked}
            {@const openLabel = s.score
              ? s.score.label
              : s.parts.find((p) => p.sha === openSha)?.label ?? s.parts[0].label}
            <li class="dl-row" class:omitted={!included}>
              <label class="dl-check">
                <input
                  type="checkbox"
                  checked={included}
                  onchange={(e) => (omitSlugs[s.slug] = !e.currentTarget.checked)}
                />
                <a href={viewHref(openSha, `${s.title} — ${openLabel}`)}>
                  {s.title}
                </a>
              </label>
              {#if s.score}
                {#if pages > 1}
                  <select
                    class="dl-part"
                    value={pageFor(s)}
                    disabled={!included}
                    onchange={(e) => (pagePick[s.slug] = e.currentTarget.value)}
                  >
                    <option value="all">All pages ({pages})</option>
                    {#each Array(pages) as _, i (i)}
                      <option value={String(i + 1)}>Page {i + 1}</option>
                    {/each}
                  </select>
                {:else}
                  <span class="dl-label">{s.score.label}</span>
                {/if}
              {:else if s.parts.length > 1}
                <select
                  class="dl-part"
                  value={picked}
                  disabled={!included}
                  onchange={(e) => (partPick[s.slug] = e.currentTarget.value)}
                >
                  <option value="all">All parts ({s.parts.length})</option>
                  {#each s.parts as p (p.sha)}
                    <option value={p.sha}>{p.label}</option>
                  {/each}
                </select>
              {:else}
                <span class="dl-label">{s.parts[0].label}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p class="hint">
          No charts for {packetInstLabel} ({packetFormat === 'lyre' ? 'Lyre' : 'Letter'}) in this
          packet. Try another instrument or format.
        </p>
      {/if}
    </div>
  {/if}

  <!-- Delete gig -->
  {#if canEdit}
    <form
      class="delete-gig"
      method="POST"
      action="?/deleteGig"
      use:enhance={() => async ({ result, update }) => {
        if (result.type === 'success') {
          await goto('/gigs', { invalidateAll: true });
        } else {
          await update();
        }
      }}
    >
      <button
        type="submit"
        class="danger-btn"
        onclick={(e) => {
          if (!confirm('Delete this gig? This cannot be undone. The Gig sheet sync will remember the deletion and won\'t bring it back.')) e.preventDefault();
        }}>Delete gig</button
      >
    </form>
  {/if}
</section>

<style>
  .detail {
    max-width: 880px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .detail.hidden {
    display: none;
  }

  .top-links {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px 16px;
  }

  .back {
    color: var(--accent-strong);
    text-decoration: none;
    font-size: 0.85rem;
    font-weight: 600;
  }

  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }

  h2 {
    font-size: clamp(1.4rem, 3vw, 2rem);
    margin: 4px 0;
  }

  h2.canceled {
    text-decoration: line-through;
    text-decoration-thickness: 2px;
    color: var(--muted);
  }

  .import-badge {
    font-size: 0.62rem;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #2f5d62;
    background: #eaf1f1;
    border: 1px solid #b9d3d3;
    border-radius: 999px;
    padding: 1px 8px;
    vertical-align: middle;
    margin-left: 6px;
    white-space: nowrap;
  }

  .cancel-badge {
    text-decoration: none;
    vertical-align: middle;
    margin-left: 8px;
    font-size: 0.62em;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #b3261e;
    background: #fbe9e7;
    border: 1px solid #f3c6c0;
    border-radius: 999px;
    padding: 2px 9px;
    white-space: nowrap;
  }

  .offline-edit {
    margin: -8px 0 0;
    padding: 10px 12px;
    border: 1px solid #d9a441;
    border-radius: 8px;
    background: #fff8e2;
    color: #6f4b00;
    font-size: 0.92rem;
    font-weight: 700;
  }

  h3 {
    font-size: 1.05rem;
  }

  .edit {
    min-height: 38px;
    padding: 0 14px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
  }

  .editor-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  /* Read-only info block */
  .info {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 16px 20px;
    display: grid;
    gap: 16px;
  }

  .info.has-map {
    grid-template-columns: minmax(0, 1fr) 190px;
  }

  .info-copy {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .gig-map {
    width: 190px;
    aspect-ratio: 1;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: 7px;
  }

  @media (max-width: 680px) {
    .info.has-map {
      grid-template-columns: minmax(0, 1fr);
    }

    .gig-map {
      width: min(100%, 320px);
    }
  }

  .when {
    font-weight: 700;
    font-size: 1.05rem;
  }

  .call-time {
    font-weight: 600;
    color: var(--accent-strong);
  }

  .time-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    color: var(--ink);
  }

  .loc {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .addr {
    color: var(--muted);
  }

  .maps {
    color: var(--accent-strong);
    font-weight: 600;
    align-self: flex-start;
  }

  .notes {
    white-space: pre-wrap;
    color: var(--ink);
  }

  .public-notes {
    white-space: pre-wrap;
    color: var(--ink);
    margin-top: 6px;
  }

  .public-link {
    margin-top: 10px;
    font-size: 0.85rem;
    color: var(--muted);
  }

  .event-url {
    margin-top: 6px;
    font-size: 0.9rem;
  }

  .event-url-label {
    color: var(--muted);
    font-size: 0.8rem;
    margin-left: 6px;
  }

  .add-cal {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }

  .add-cal-label {
    font-size: 0.85rem;
    color: var(--muted);
  }

  .cal-btn {
    min-height: 32px;
    display: inline-flex;
    align-items: center;
    padding: 0 12px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    font-weight: 600;
    font-size: 0.8rem;
    cursor: pointer;
    text-decoration: none;
  }

  .cal-btn:hover {
    border-color: var(--accent-strong);
  }

  /* Public vs band-only is the one distinction on this page that must never be
     misread, so it's a badge on both the editor field and the read-only view —
     not a caption someone can skim past. */
  .tag {
    display: inline-block;
    text-transform: uppercase;
    font-size: 0.62rem;
    font-weight: 800;
    letter-spacing: 0.06em;
    border-radius: 999px;
    padding: 2px 8px;
    vertical-align: 1px;
  }

  .tag.public {
    background: #cc0000;
    color: #fff;
  }

  .tag.private {
    background: var(--line);
    color: var(--muted);
  }

  /* Info editor */
  .info-form {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .field span {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--muted);
  }

  .field .hint {
    font-weight: 400;
    font-size: 0.76rem;
  }

  .location-pin {
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .location-pin legend {
    padding: 0 4px;
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--muted);
  }

  .location-pin .hint {
    color: var(--muted);
    font-size: 0.76rem;
  }

  .location-map {
    height: 340px;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: 6px;
  }

  .clear-location {
    align-self: flex-start;
  }

  .check {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .check input {
    width: 20px;
    height: 20px;
    min-height: auto;
    flex: none;
  }

  .check span {
    font-size: 0.85rem;
    color: var(--ink);
  }

  input,
  textarea,
  select {
    min-height: 40px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    padding: 6px 10px;
    font: inherit;
  }

  textarea {
    min-height: auto;
  }

  .times {
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .times legend {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--muted);
    padding: 0 4px;
  }

  .time-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .hint {
    color: var(--muted);
    font-size: 0.8rem;
  }

  .form-actions {
    display: flex;
    gap: 10px;
  }

  .primary-btn {
    min-height: 40px;
    padding: 0 18px;
    border-radius: 6px;
    border: 1px solid var(--accent-strong);
    background: var(--accent);
    color: #fffdf7;
    font-weight: 700;
    cursor: pointer;
  }

  .ghost-btn {
    min-height: 40px;
    padding: 0 14px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    cursor: pointer;
  }

  /* Attendance / RSVP */
  .attendance {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .attendance h3 {
    margin: 0;
  }

  .my-rsvp {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .my-rsvp-label {
    font-weight: 700;
    font-size: 0.9rem;
  }

  .rsvp-buttons {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .rsvp-buttons form {
    display: inline;
  }

  .rsvp-btn {
    min-height: 40px;
    padding: 0 16px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    font-weight: 700;
    font-size: 0.85rem;
    cursor: pointer;
  }

  .rsvp-btn:hover {
    border-color: var(--accent);
  }

  /* The active reply is filled in its status color. */
  .rsvp-btn.active.yes {
    background: #2e7d32;
    border-color: #2e7d32;
    color: #fffdf7;
  }

  .rsvp-btn.active.maybe {
    background: #b26a00;
    border-color: #b26a00;
    color: #fffdf7;
  }

  .rsvp-btn.active.no {
    background: #b3261e;
    border-color: #b3261e;
    color: #fffdf7;
  }

  .rsvp-clear {
    min-height: 40px;
    padding: 0 12px;
    border-radius: 6px;
    border: 0;
    background: none;
    color: var(--muted);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }

  .rsvp-clear:hover {
    text-decoration: underline;
  }

  .att-group h4 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 8px;
    font-size: 0.92rem;
  }

  .att-count {
    color: var(--muted);
    font-weight: 600;
    font-size: 0.8rem;
  }

  .att-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .attendee {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .att-inst {
    flex: none;
    width: 28px;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .att-inst img {
    max-width: 28px;
    max-height: 28px;
    object-fit: contain;
  }

  .att-glyph {
    font-size: 1.1rem;
    line-height: 1;
  }

  .att-avatar {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    object-fit: cover;
    border: 1px solid var(--line);
    background: #efece3;
  }

  .att-name {
    font-weight: 600;
    font-size: 0.9rem;
  }

  /* Editor's per-row reply changer, pushed to the right. */
  .conflict-why {
    flex-basis: 100%;
    font-size: 0.78rem;
    color: #4a3a16;
    background: #fff7e6;
    border-radius: 6px;
    padding: 6px 10px;
  }

  .sheet-conflict {
    font: inherit;
    font-size: 0.68rem;
    font-weight: 800;
    color: #8a5200;
    background: #fff7e6;
    border: 1px solid #f0c674;
    border-radius: 999px;
    padding: 2px 8px;
    min-height: 28px;
    cursor: help;
    white-space: nowrap;
  }

  .att-edit {
    margin-left: auto;
  }

  .att-edit select {
    min-height: 34px;
    font-size: 0.8rem;
    padding: 0 8px;
  }

  .att-empty {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .add-attendee {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
    padding-top: 6px;
    border-top: 1px solid var(--line);
  }

  .add-attendee select {
    flex: 1;
    min-width: 140px;
  }

  /* Sets */
  .sets {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .set {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .set-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .set-actions {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .set-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .rename-set {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .rename-set input {
    min-height: 40px;
  }

  .perform {
    min-height: 44px;
    padding: 0 16px;
    border-radius: 6px;
    border: 1px solid var(--accent-strong);
    background: var(--accent);
    color: #fffdf7;
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
  }

  /* Practice is the lower-key sibling of Perform: same shape, outlined. */
  .practice-set {
    min-height: 44px;
    padding: 0 16px;
    border-radius: 6px;
    border: 1px solid var(--accent-strong);
    background: var(--paper);
    color: var(--accent-strong);
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
  }

  .danger-link {
    border: 0;
    background: none;
    color: #b3261e;
    font-weight: 600;
    font-size: 0.8rem;
    cursor: pointer;
    padding: 0;
  }

  .songs {
    margin: 0;
    padding-left: 22px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .songs li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .song-title {
    font-weight: 600;
    color: var(--ink);
    text-decoration: none;
  }

  .song-title:hover {
    color: var(--accent-strong);
    text-decoration: underline;
  }

  .song-tools {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .song-tools form {
    display: inline;
  }

  .dl {
    color: var(--accent-strong);
    font-size: 0.8rem;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }

  .no-chart {
    color: var(--muted);
    font-size: 0.75rem;
    font-style: italic;
  }

  .icon {
    min-width: 30px;
    min-height: 30px;
    border-radius: 5px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    cursor: pointer;
    font-size: 0.9rem;
    line-height: 1;
  }

  .icon:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .icon.danger {
    color: #b3261e;
  }

  .empty-set {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .add-song,
  .add-set {
    display: flex;
    gap: 8px;
  }

  .add-song select {
    flex: 1;
  }

  .add-set input {
    flex: 1;
  }

  .add-btn {
    min-height: 40px;
    padding: 0 14px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  /* Downloads */
  .downloads {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .dl-pickers {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }

  .dl-pick {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 160px;
  }

  .dl-pick span {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--muted);
  }

  .packet-btn {
    align-self: flex-start;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    padding: 0 18px;
    border-radius: 6px;
    border: 1px solid var(--accent-strong);
    background: var(--accent);
    color: #fffdf7;
    font-weight: 700;
    text-decoration: none;
  }

  .dl-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .dl-list a {
    color: var(--accent-strong);
    text-decoration: none;
    font-weight: 600;
  }

  .dl-label {
    color: var(--muted);
    font-weight: 400;
  }

  .packet-btn.disabled {
    background: var(--panel);
    color: var(--muted);
    border-color: var(--line);
    cursor: default;
  }

  .packet-btn.busy {
    opacity: 0.7;
    cursor: progress;
  }

  .dl-row {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 38px;
  }

  .dl-check {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: 1;
    min-width: 0;
  }

  .dl-check input {
    width: 20px;
    height: 20px;
    flex: none;
  }

  .dl-check a {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .dl-row.omitted .dl-check a,
  .dl-row.omitted .dl-label {
    opacity: 0.45;
  }

  .dl-part {
    /* Uniform width for every row's picker — long part/page labels just
       truncate rather than stretching the control to fit. */
    flex: none;
    width: 12rem;
    max-width: 45vw;
    min-height: 38px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .delete-gig {
    margin-top: 8px;
  }

  .danger-btn {
    min-height: 40px;
    padding: 0 16px;
    border-radius: 6px;
    border: 1px solid #b3261e;
    background: transparent;
    color: #b3261e;
    font-weight: 700;
    cursor: pointer;
  }

  /* Perform-set overlay (mirrors ScoreOverlay performance mode). */
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: #202124;
    color: #fffdf7;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .floating {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    border-radius: 10px;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  .pos {
    font-size: 0.78rem;
    color: #dfddd4;
    white-space: nowrap;
  }

  .floating button {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
    white-space: nowrap;
  }

  .floating .ghost {
    background: rgba(255, 253, 247, 0.12);
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
  }

  .floating .ghost:disabled {
    opacity: 0.4;
    cursor: default;
  }

  /* Back arrow — the single, consistent exit, top-left on every overlay. Shared
     look between the Practice top bar and the floating Perform arrow. */
  .overlay .exit {
    min-width: 44px;
    min-height: 44px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 1.4rem;
    line-height: 1;
    background: rgba(255, 253, 247, 0.12);
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
    border-radius: 8px;
    cursor: pointer;
  }

  .overlay .exit:hover {
    background: rgba(255, 253, 247, 0.22);
  }

  /* Perform: back arrow + current title in a solid dark pill (top-left), so they
     stay visible even where the white score page reaches the corner. */
  .perform-corner {
    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 70vw;
    padding: 6px 12px 6px 6px;
    border-radius: 10px;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  /* Part / Format pickers, styled for the dark cluster. */
  .floating .sel {
    display: inline-flex;
    flex-direction: column;
    gap: 2px;
  }

  .floating .sel .eyebrow {
    font-size: 0.6rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #b9b6ac;
  }

  .floating .sel select {
    min-height: 44px;
    padding: 0 8px;
    border-radius: 6px;
    background: rgba(255, 253, 247, 0.12);
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
    font-size: 0.8rem;
    font-weight: 700;
  }

  .floating .sel select option {
    color: #202124;
  }

  /* Shown when a song has no chart for the chosen instrument/part/format. */
  .no-chart {
    margin: auto;
    text-align: center;
    color: #dfddd4;
    padding: 24px;
  }

  .no-chart .hint {
    font-size: 0.85rem;
    color: #b9b6ac;
    margin-top: 8px;
  }

  /* Current title, inline in the perform-corner pill beside the back arrow. */
  .now-playing {
    font-size: 0.9rem;
    color: #f2d36b;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .run-mode {
    display: inline-block;
    margin-right: 8px;
    padding: 1px 8px;
    border-radius: 999px;
    background: rgba(242, 211, 107, 0.18);
    color: #f2d36b;
    font-size: 0.68rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    vertical-align: middle;
  }

  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    justify-content: center;
    padding: 12px;
  }

  /* Practice run: one top bar (mirrors the single-song practice bar). It runs
     along the top of the page in normal flow — reserving its height so the
     score sits below with no overlap. A single flex row: the compact player
     grows to fill, pushing the song navigation flush right so Next song lands
     at the very end. */
  .practice-bar {
    margin: 12px 12px 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 8px 12px;
    border-radius: 10px;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  .practice-bar .ghost {
    min-height: 44px;
    padding: 0 12px;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
    white-space: nowrap;
    background: rgba(255, 253, 247, 0.12);
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
  }

  .practice-bar .ghost:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .practice-bar .pos {
    font-size: 0.78rem;
    color: #dfddd4;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

</style>
