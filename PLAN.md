# PLAN.md - Music Production Pipeline

Working plan for moving the band's music from "whatever is in Drive" to
app-owned, version-controlled masters that render every player-facing output.
This file carries decisions and next steps across agent sessions; update it when
a decision changes or a step lands. The broader product design stays in
`docs/design.md` (see its MuseScore Automation and Milestones sections, which
this plan extends).

**Public-safety:** this repository is public (AGENTS.md Hard Rule 1). Keep this
file to decisions, architecture and aggregate counts. Song titles, Drive folder
or file IDs, member names and any music content belong in the private scores
repository (below) or in the gitignored `data/` volume, never here.

## Decisions (as of 2026-11)

1. **LilyPond is the long-term master format.** Each song is eventually mastered
   as LilyPond source (`.ly`). During the transition the app supports both
   MuseScore (`.mscz`) and LilyPond masters, chosen per song.
2. **MuseScore becomes a converter, not the renderer.** Its CLI exports
   `.mscz` -> MusicXML; `musicxml2ly` (shipped with LilyPond) plus a versioned
   set of deterministic *fixup rules* produces `.ly`. Current MuseScore cannot
   export LilyPond directly. MuseScore stays in the pipeline for conversion and,
   for now, MP3 practice audio.
3. **LilyPond renders everything player-facing.** Per-part letter and 7x5 lyre
   layouts are LilyPond templates (paper size, staff size, margins, header),
   replacing the MuseScore style/fit-rung ladder in `src/scores/formats.js` and
   the post-hoc header stamping. LilyPond also emits PNG/SVG pages and MIDI.
4. **A private GitHub repository holds the ground truth** (working name
   `mbbb-scores`): masters and the inputs needed to rebuild them, but no
   renderings (PDF, PNG, SVG, MIDI, MP3). Renderings are build outputs, built by
   the app into `data/cas/`.
5. **Git is the lineage layer for the text masters.** A commit is a version. The
   app records the source commit SHA on every output it builds. Commits carry
   provenance trailers (source master hash, converter/fixup revisions, and for
   AI-assisted work the prompt id/hash, model and cost). Pull requests are the
   human review gate: CI renders and checks; merging publishes.
6. **AI is used only to extract music from PDFs** where no MuseScore master
   exists (optical music recognition). Everything else (conversion,
   transposition, rendering, verification) is deterministic. Not planned: AI
   visual QA of renders, AI classification, AI arranging, a general prompt
   library.
7. **Drive stays the import source, and becomes an export target too.** Some
   members use Drive instead of the website, so newly generated parts are also
   published to a Drive folder they can reach, with standardized app-generated
   filenames (Hard Rule 3). This needs write access for the app's service
   account on that one export folder (today it is `drive.readonly`).
8. **Most pressing deliverables:** E-flat alto horn parts, usually transcribed
   from trombone and occasionally from saxophone; and trumpet parts covering
   alto sax melody lines now that the band has fewer sax players.
9. **The whole pipeline is admin-only.** Every file conversion (MuseScore ->
   LilyPond, transposition, re-rendering, OMR, and the AI correction pass) is
   started only by an admin; organizers and members cannot start one. Enforce
   the role on the server when a job is created, not just by hiding controls.
   Record who started each job, and for AI jobs the model and cost.

## Pipeline Shape

```text
.mscz master --(MuseScore CLI)--> MusicXML --(musicxml2ly + fixups rN)--> song.ly
PDF-only part --(OMR: Audiveris + Opus 5.5 correction)--> MusicXML/.ly (draft PR)
song.ly --(part templates + transposition)--> letter PDF, lyre PDF, PNG/SVG, MIDI
outputs --> data/cas (website) and the Drive export folder (Drive-only members)
```

### Private scores repository (proposed layout)

```text
songs/<song-slug>/
  meta.yaml      # title, arranger, mode: mscz|ly, source master (Drive id + sha256)
  music.ly       # notes, one variable per part, written at concert pitch
  parts.ly       # parts, instruments, transpositions, \tag selections
fixups/          # versioned post-musicxml2ly rules, re-applied every conversion
templates/       # may instead live in this public repo (layout, no music)
```

- **`mode: mscz`**: the `.mscz` in Drive is the master; `.ly` is regenerated
  from it by the pipeline bot and never hand-edited (fixes go into `fixups/`).
- **`mode: ly`**: the song has migrated, or never had a MuseScore master
  (PDF-only songs extracted by OMR). Hand and AI edits land via PRs.
- **Access:** the app clones the repo into `data/scores/` and pulls on a push
  webhook (and in the daily job). It writes through a GitHub App or a
  fine-grained token scoped to that repository only, held in Railway config.
  Keep collaborators to the core music team: arrangements are copyrighted.

## Verification

- **Conversion fidelity (no AI):** MuseScore and LilyPond both export MIDI.
  Compare note events (pitch, onset, duration) per part between the MuseScore
  MIDI and the LilyPond MIDI. This catches transposition errors, dropped
  measures and broken repeats. Only passing parts publish automatically.
- **OMR accuracy:** score OMR output against songs that have both a PDF and a
  `.mscz` master, using the same MIDI comparison, before trusting it on PDF-only
  songs. Also LilyPond bar checks, consistent key/time signatures, instrument
  range checks, and equal measure counts across a song's parts.
- **Human gate:** outputs land as drafts or PRs with side-by-side page images;
  an admin publishes.

## PDF -> Notation (the one AI step)

1. First pass with a dedicated OMR engine (Audiveris, open source, MusicXML out).
2. Convert to `.ly`.
3. Claude Opus 5.5 (`claude-opus-5-5`, via `@anthropic-ai/sdk`) correction
   loop, one system (line of music) at a time: original page crop + render of
   the current guess + that system's source -> targeted edits; at most 2-3
   rounds; uncertain measures get `% CHECK:` comments.
4. The automatic checks above, then a PR for human review (`mode: ly`).

Notes: set `output_config.effort` explicitly (Opus 5.5 defaults to `medium`),
use structured outputs for the edit list, enable the refusal fallback, cache the
stable system prompt, and use the Batch API (half price) for bulk backfills.
Record tokens and cost per run. Pricing: $4 / $20 per million input/output
tokens. If handwritten parts defeat stage 1, measure Opus 5.5 as the primary
transcriber instead. Keep whichever wins on the accuracy scores.

## Transposition Reference

Write music at concert pitch and let LilyPond produce each written part. A
transposed part is deterministic; the judgment call is **range**, so the tool
range-fits by octave per phrase and flags the measures it moved.

| Source part (written) | Target part (written) | Interval | Notes |
|---|---|---|---|
| Trombone, bass clef, concert pitch | E-flat alto horn | concert up a major 6th (`\transpose es c'`) | Low trombone notes land below the horn's range: octave up per phrase |
| E-flat alto sax | E-flat alto horn | same written pitch | Range check only: sax parts run higher than the horn |
| E-flat alto sax | B-flat trumpet | written down a perfect 5th (`\transpose c' f`; F major → B-flat major) | Range check for trumpet (F♯3–A5 written) |
| B-flat tenor sax | B-flat trumpet | written down an octave | Same key; range check |
| Concert pitch (score) | B-flat trumpet | concert up a major 2nd (`\transpose bes c'`) | |

The band's trombone parts are bass clef at concert pitch (confirmed 2026-11), so
trombone sources need no transposition step beyond the target instrument's.
Practical ranges for our players are still to be confirmed with the horn and
trumpet sections, since the range-fit step depends on them.

## Inventory (aggregate only)

Drive library crawl, 2026-11 (read-only, filenames and metadata only). Counts
only; the per-song list belongs in the private scores repository.

| | Songs |
|---|---|
| Song folders in the library | 52 |
| MuseScore master + PDF parts | 22 |
| PDF-only (no MuseScore master found) | 30 |
| PDF-only with no separate parts (one combined PDF) | 6 |
| Trombone part but no alto horn part, `.mscz` master available | 17 |
| Trombone part but no alto horn part, PDF-only | 19 |
| Alto sax part but no trumpet part | 1 (PDF-only) |

Observations that matter for the pipeline:

- Members usually keep a song's `.mscz` and its PDF renders in the same song
  folder. The app's song folders are mostly shortcuts into a second shared
  tree, which also holds the only copies of a few songs.
- The PDF-only parts look engraved (notation-software export names, extractable
  text), not scanned, which favors OMR. A handful of songs exist only as one
  combined all-parts PDF and may be scans.
- A few PDF-only songs may have recoverable masters (recent MuseScore-style
  exports, a zip that may contain a source), so check before running OMR.
- Duplicates are common ("Copy of" files, versioned exports, wrapper folders),
  and some instrument-index folders hold files found nowhere else.
- **Privacy:** an instrument-index folder in the library also contains copies of
  member-information and contact documents. Importers and any future Drive
  crawler must stay restricted to music file types and never ingest those.

Re-crawled 2026-11-26 (master-count corrections above). Some `.mscz` files
carry Drive mime type `application/x-zip`, so a mime-only search misses them;
the sync's classifier already matches the `.mscz` extension.

## Experiment Results (2026-11)

Phase 1 trials, run in a cloud dev container with the production toolchain
(MuseScore 4.7.7 under Xvfb, LilyPond 2.24.3). Scored by the MIDI note
comparison above: pitch sequence per part, then rhythm of matched notes.

### 1a. `.mscz` -> MusicXML -> `.ly` (3 songs, 35 pitched parts)

- **Pitched parts: 31 of 35 match the MuseScore MIDI note for note** (two songs
  23 of 23 after rule 1; the third 8 of 12). The other 4 differ only in cue
  notes (rule 3) and in how grace notes and glissandos play back, so the
  comparison should tolerate those. Repeats (one song has 48 repeat signs)
  survive.
- Fixup rules found so far:
  1. Drop `\key c \none`, which musicxml2ly writes on percussion staves and
     LilyPond rejects (the whole file fails to compile without this).
  2. Map unpitched percussion to `\drummode` names. Drum staves currently come
     out as pitched notes or silent in MIDI; the timing of the notes that do come
     through is exact.
  3. Cue notes: print small and silent (musicxml2ly makes them full size and
     audible). *Done v1.72.1:* cue notes are tagged with a notehead colour in
     the MusicXML before conversion (the one fact musicxml2ly carries through)
     and become `\mbbbCue`: small in scores and parts, a silent skip in the
     MIDI. A cue chord prints as its first note. Drum-staff rests written at a
     staff position also convert now (they stopped a song from compiling).
  4. Title from the catalog, not the MusicXML (scores often say "Untitled
     score"); flat sign in instrument names ("B♭") is dropped.
- MuseScore 4.6+ files need MuseScore 4.7.x to open (now in the Railway image).

### 1b. OMR on part PDFs of songs that have a master (Audiveris 5.11)

| Part type | Pitch accuracy of notes read | Rhythm accuracy | Notes |
|---|---|---|---|
| Brass (4 parts) | 100% (no wrong pitches) | 96-98% | 0-12% of notes missing, all structural |
| Alto sax (1 part) | 87.6% of master | 63.5% | lost multi-rests, missing x-noteheads, false ties |
| Snare, 5-line | 48% of hits | 18.5% | unusable |
| Snare, 1-line | - | - | Audiveris fails ("no multi-line staves") |
| Combined all-parts PDF | - | - | treated as one movement per part; only the first exports; 1-line drum pages fail |

- Errors are mostly **structural**: multi-measure rest counts read as 1, a
  missed end-repeat, and spurious ties, rather than wrong pitches.
- Installing Tesseract English data lets Audiveris read titles, part names and
  rehearsal marks but does not change note accuracy.
- Throughput: about 8 s per 2-page part.

### 1b. AI correction pass (one part, done by hand as a stand-in)

Comparing the original PDF against a render of the OMR result, page by page,
found every error class above from the images alone (9 edits). Result for the
worst pitched part: **pitch 87.6% -> 97.3%, rhythm 63.5% -> 99.4%** of the
master. The residue was the staff position of x-noteheads and one missed note,
which a second round should catch. Estimated API cost for the automated loop:
about $1-1.50 per part (2-3 rounds), about $400-550 for the 30 PDF-only songs,
or half that with the Batch API.

### 1c. Vector PDF reading with copyist (2026-12)

[copyist](https://github.com/fermata-music/copyist) (Rust, MIT/Apache-2.0, no
model or server) reads the music straight out of a PDF a notation program wrote:
the music font's glyphs, staff lines, stems and beams, not pixels. A scan is
refused.

**Library survey** (1,354 unique PDFs in the synced library, read-only):

| Kind | PDFs |
|---|---|
| Notation-program PDF with a music font | 1,280 (95%): MuseScore 1,168, LilyPond 51, Finale 20, Sibelius 17, Dorico 1, unknown 23 |
| Program-made, music font copyist doesn't list (mostly Finale's Broadway Copyist) | 50 |
| Scan or image-based | 20 |
| Missing from storage | 4 |

52 of the 62 songs without a MuseScore master have at least one
notation-program part PDF; 1 has only scans.

**Trial:** 274 part PDFs (drums left out) from the 23 songs with both a
MuseScore master and part PDFs. Each was scored per part against the master
exported by MuseScore, bar by bar and note by note (pitch and length).
- Some PDFs are another version of the arrangement than the master, so absolute
  figures understate both readers; compare them with each other.
- Audiveris (plus our printed-bar-number repair) ran on a random sample of 25
  of those parts.

| Reader | Parts | Notes matched | Parts ≥ 98% right | Bars with notes that match no master bar |
|---|---|---|---|---|
| copyist, review mode | 211 | 82.1% | 148 (70%) | 8.5% |
| sample: copyist | 25 | 82.2% | 20 | 7.1% |
| sample: Audiveris + bar repair | 25 | 86.8% | 12 | 16.7% |

- **Speed:** copyist read all 274 PDFs in 45 s in total. Audiveris takes about
  70 s per part.
- **Where copyist is better:** it reads most parts essentially perfectly, with
  half Audiveris's rate of wrong bars. It spells accidentals as printed and
  carries them through the bar and over ties. It read the trombone bars whose
  carried flat the AI pass had dropped exactly right.
- **Where it fails:** it fails a whole part at a time, by misreading the bar
  structure. Examples: a multi-bar rest's count read as a 42/44 time
  signature; a part read in 1/4, collapsing a 77-bar part into 44 bars. Its
  review mode flags such parts with many questions (about 7.6 per part where
  the bar count is off, against 1.0 where it agrees). Audiveris keeps the bar
  structure because our repair re-counts bars against the printed numbers.
- **Declines:** its plain mode refuses a PDF if more than an eighth of its bars
  don't add up (about 51 of 274). Review mode never refuses an engraved PDF,
  only scans and unknown fonts; it flagged 1,714 bars in 256 PDFs.

**Built (v1.86.0): copyist is the first reader.**
1. Each part PDF is read with copyist's review mode (`src/omr/copyist.js`,
   via our CLI `native/copyist-read` over our fork of copyist, pinned by
   commit in its Cargo.toml; Dockerfile stage `copyist`, `COPYIST_BIN`).
2. `checkStructure` compares its line starts with the printed measure numbers:
   a constant offset is fine, offset growth is a collapsed multi-bar rest and is
   expanded, and a different line count or a line with too many bars sends the
   part to Audiveris + bar repair, as before. On the trial this kept 161 of 211
   parts (90.9% of notes matched; a sample scored 94.1% vs Audiveris's 91.4%).
   A scan or an unknown font is refused and also goes to Audiveris.
3. The AI pass still checks every page of every part (copyist's doubtful bars
   are listed in the report). An admin can pick **Audiveris only** per song on
   its Generated page when copyist's parts look wrong; the choice sticks.

**Follow-ups:**
- **Check upstream copyist for updates** every month or two
  (`native/copyist-read/README.md` has the steps). It is weeks old with
  one main author; re-run this trial before adopting a new commit, and bump
  `COPYIST_SNAPSHOT` so every part is read again. Upstream asks for PDFs it
  gets wrong, but the band's are copyrighted, so report failures by
  description only.
- Run the AI pass only on pages holding flagged bars (or fallback parts), to
  cut cost, once copyist's unflagged bars prove reliable in review.
- A per-part reader override, if a song mixes good and bad copyist parts.

### Decision gate

- **Adopt LilyPond rendering for `.mscz` songs** (pitched parts pass; rules 1-4
  are small and deterministic).
- **OMR + correction pass is viable for engraved pitched parts.** Before OMR:
  split combined PDFs into per-part PDFs (part name is text on each page).
- **Drums need another route** (Audiveris cannot read 1-line percussion
  staves): direct AI transcription of drum pages, or manual entry.
- The automated correction loop needs an Anthropic API key in Railway's service
  variables when it is built into the app; none is needed before then.

## Phases

1. **Experiments** (local, nothing committed):
   - a. `.mscz` -> MusicXML -> `.ly` -> letter/lyre on 4-5 representative songs
     (a drum part, D.S./coda, divisi, transposed horn and sax parts), scored by
     the MIDI comparison.
   - b. OMR on PDFs of songs that also have a `.mscz`, scored the same way,
     before and after the Opus 5.5 correction pass, with cost per page.
   - Decision gate: adopt LilyPond rendering only if most parts pass with a
     small set of fixup rules.
2. **Transcription quick win:** alto horn from trombone for the 17 songs with
   a `.mscz` master, using the deterministic transposition table and
   range-fitting, delivered as letter and lyre PDFs (and to the Drive export
   folder). The one alto-sax-to-trumpet need is PDF-only, so it waits for OMR.
   *Done v1.73.0:* a LilyPond build of a song with no alto horn part of its own
   adds "Alto Horn E♭ (from Trombone N)" parts (Letter + Lyre) for each tenor
   trombone: up a major sixth in treble clef, each phrase (notes between rests)
   moved by an octave when that keeps more of it in G3–G5 written. The build
   report lists moved bars and notes still out of range. Horn parts stay out of
   the full score and band MP3. Drive export waits on the export-folder work.
   *Done v1.74.0:* every build (MuseScore or OMR draft) also engraves a B-flat
   trumpet reading of each alto sax part. It is not a trumpet part: players
   pick the alto sax part and switch "Read as" to trumpet in the Score view,
   the Practice bar, or the Perform toggle, so the trumpet picker stays clean.
   Readings from an OMR draft are labelled draft. The same release fixed the
   range fitter skipping E♭/A♭ notes written `es`/`as`.
3. **Private scores repository** (owner approval needed to create it and its
   bot credentials): layout above, templates, `fixups/`, CI that compiles every
   changed song and runs the MIDI check.
4. **App integration:** *started 2026-11-26 (v1.67.0):* admins build any song
   with a MuseScore master into LilyPond output from the Generated tab (full
   score, Letter + Lyre parts, band MP3 via fluidsynth, per-part MIDI check);
   output is app-owned (`data/lilypond/state.json`) and supersedes the
   MuseScore-built set. *v1.68.0:* PDF-only songs get a draft master: OMR per
   part PDF, bar counts repaired from the printed system measure numbers,
   transposition added, parts merged, then a full score and band MP3 (drafts
   mask nothing). *v1.69.0:* optional AI correction pass (admin "Build with
   AI"): Opus 5.5 corrects each page against its image in a compact bar
   notation; bars are checked against the time signature before use; cost is
   recorded per build. With hand-written answers in the same format, a part
   went from 10% to 100% agreement with its MuseScore master; the model's own
   accuracy is still to be measured on real songs. *v1.75.0:* drafts engrave
   every part for side-by-side review against the band's PDFs. *v1.76.0:*
   whole-song draft/publish: "Publish to players" makes a reviewed draft replace
   the band's PDFs (which stay selectable as "original PDF"); generated PDFs
   print the LilyPond version and master source beside the render date. Still
   to do: drums from PDFs, splitting combined PDFs, and the private scores repo
   and commit lineage.
   Original plan: pipeline steps (convert -> commit with trailers -> build
   letter/lyre), lineage recorded by commit SHA, draft/publish, published
   generated parts mask the manual PDFs they replace (by lineage rather than by
   Drive source label), and an admin view of open score PRs with previews.
5. **Drive export:** write access on one export folder; mirror published
   outputs with standardized names.
6. **OMR backfill** of PDF-only songs, prioritizing those that need alto horn
   or trumpet parts (19 trombone-sourced, per the inventory).

## Open Questions

- Where Audiveris runs for OMR (Java 25, ~80 MB package): the Railway image or
  a separate worker. MuseScore conversion now runs in the Railway image.
- Whether original source PDFs for PDF-only songs are stored in the private
  repo (Git LFS) or stay in Drive, referenced by hash.
- Practical written ranges for alto horn and trumpet players.
- Location and sharing of the Drive export folder; whether it replaces or sits
  beside the current library folders.
- Monthly cap for API spending on the OMR step.

## Backlog: Split the Music Engine From the Band App?

*Status: discussion only, nothing decided (2026-12).* The repository holds two
products. One is the **music engine**: MuseScore/OMR/AI → MusicXML → LilyPond →
PDFs, MIDI and MP3, with the build cache, fidelity check, derived parts and
practice mixes. The other is the **band app**: library, practice and perform
views, gigs, RSVPs, members and packets. Should the engine move out and be
imported as a library?

**Where the seam already is.** The engine is `src/lilypond`, `src/omr` and
`src/scores` (about 5,100 lines). It is plain JS, uses no SvelteKit, and imports
only two app helpers (`src/sync/instruments.js`, `src/sync/slugify.js`). The app
reaches it through a few adapters in `src/lib/server`: `lilypond-runner` (queue,
abort, history), `lilypond-store` (state, CAS), `build-cache`, `practice-mix`,
`render` and `library`. The leaks run the other way. `catalog-entries.js` turns
outputs into app catalog records, the runner knows engine log wording (and
`build-progress.ts` parses it), and the engine's report shape is the history
schema.

**Reasons to split**
- **Deploys kill builds.** The engine runs in the web process, so every app
  deploy stops a running build. Hell's AI build was lost this way. This is a
  *process* problem, and a separate worker service fixes it with or without a
  separate repo.
- **The scores repository (Phase 3)** wants the engine in its CI: compile a
  changed song and run the MIDI check on every PR. That needs the engine as an
  installable package, not a SvelteKit app.
- **Image weight and risk.** MuseScore, Xvfb, LilyPond, fluidsynth, Audiveris
  and Java are in the web image. They make app deploys slow and put a crash in a
  native tool in the same process as players' requests.
- **Clearer change control.** Engine changes need cache `RECIPES` bumps,
  fixture songs and cost awareness (AI). App changes need e2e and tablet checks.
  Different reviews suit them.
- **Reuse.** Another band could run the engine without this app's members and
  gigs.

**Reasons not to (yet)**
- **One person, one deploy.** A separate repo means two PRs, a version pin to
  bump, and a lockstep problem for every change that crosses the seam. Most
  recent work did: report fields shown in the history, progress log wording,
  "Read as" transpositions.
- **The interface is still moving.** The report, outputs and draft/publish
  shapes change most releases. Freezing them as a package API now adds friction
  without stability.
- **Nothing else consumes it today.** The scores repo and CI don't exist yet.

**Proposed path (cheapest first, each step useful alone)**
1. **Enforce the boundary in place.** Move the engine to `packages/engine`
   (npm workspace, same repo), with its own `package.json`, tests and README.
   Move `instruments`/`slugify` into it. Move `catalog-entries.js` out to the
   app's adapter. Add a test that fails if engine code imports from `src/`.
   Replace log-line parsing with structured progress events
   (`{ stage, part, page, pages, aiChanges }`) that the engine emits and the
   panel renders.
2. **Separate the process.** Run builds in a Railway worker service built from
   the engine's own Dockerfile (the heavy tools move out of the web image). It
   shares the data volume, or talks over CAS + a small job API. The web app
   queues jobs and reads progress. App deploys no longer stop builds, and the
   AI page cache stays as a backstop.
3. **Extract the repository** only when a second consumer is real (the scores
   repo CI, or another band). Publish the workspace package as is (public
   repo, no music) and pin an exact version in the app (Dependencies rules).
   Engine and app versions are then independent semvers.

**Questions for Mike**
- Is losing a running build on deploy painful enough to do step 2 soon? It
  costs a second Railway service.
- Is the private scores repo (Phase 3) still planned? It is the main reason for
  step 3.
- Would the engine be offered to other bands? That decides whether its API
  needs docs and stability promises.

## Design Notes Borrowed From manga-maker

- An inputs snapshot on every version (upstream version ids or content hashes)
  gives exact staleness ("out of date because the master changed") without
  guessing from modified times.
- Separate "out of date" (direct) from "waiting on an earlier step"
  (transitive), and regenerate only on request.
- Picking the winner among drafts is itself a recorded, versioned step.
- Avoid its weaknesses: declare pipeline steps once instead of per domain, and
  always record which prompt revision and full request produced an AI output.
