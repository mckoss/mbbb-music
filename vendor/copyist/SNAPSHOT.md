# copyist — vendored snapshot

> **Check upstream for updates periodically — it is young and changes fast; re-run the trial
> in PLAN.md 1c before adopting a new snapshot.**

This directory is a trimmed copy of the `mbbb` branch of **our fork** of the open-source PDF
music reader **copyist** (Rust, `MIT OR Apache-2.0`; see `LICENSE.md`, `LICENSE-MIT`, `LICENSE-APACHE`).
It is vendored so that upstream changes, force-pushes or the repository disappearing can never
break our build. Our own CLI wrapper, `native/copyist-read/`, depends on it by path, and the
root `Dockerfile` builds that wrapper into the image as `/usr/local/bin/copyist-read`.

| | |
|---|---|
| Upstream | https://github.com/fermata-music/copyist |
| Upstream commit | `6ba6e585f749c9b2d16d112c6d9dc3d82ed1b7b0` (short `6ba6e58`), 2026-12-05 14:23:28 -0800 |
| Our fork | https://github.com/mckoss/copyist, branch `mbbb` (upstream commit + our fixes) |
| Fork commit | `64031fb1e013ba9c2ca843612d03dda53b1bbcff` (short `64031fb`) |
| Snapshot id | `6ba6e58+mbbb1` |
| Snapshot taken | 2026-12-07 |

## Our fixes (snapshot id `6ba6e58+mbbb1`)

The fork's `mbbb` branch is the upstream commit above plus one commit per fix, each with its
tests (`cargo test -p fm-vector` in the fork: 356 passed). Fix copyist bugs **in the fork**,
never only here, then copy the result in (see Refreshing). Each fix also has a branch of its
own off upstream `main`, ready to offer upstream as a pull request:

1. `fix/stroked-multi-rest` — a multi-bar rest whose thick bar is *stroked* as a level line
   (not filled) was missed, so the bar came out as one empty `<forward>`; `multi_rests` now
   takes stroked bars too. The extra bars of a multi-bar rest carry only a whole rest (and the
   ending, if any): the words over it stay on its first bar, and a rehearsal mark written
   after the rest (at the barline it ends at) moves to its last bar (`after_rest`).
2. `fix/text-between-systems` — text between two systems was read twice, as lyrics of the
   system above and as words over the system below. `lyrics::nearer_above` now gives the
   gap's upper half to the lyrics above (never boxed text) and its lower half to the words
   below.

When the fork's `mbbb` branch changes, bump the `+mbbbN` suffix here, in `COPYIST_SNAPSHOT`
(`src/omr/copyist.js`, so rebuilds read every part again) and in `SNAPSHOT`
(`native/copyist-read/src/main.rs`). When upstream takes a fix, drop its commit from `mbbb`
at the next rebase.

## What is here

Copies of the fork's files at the commit above (byte-identical):

- `Cargo.toml` (the workspace manifest — **unchanged**: all four workspace members are
  vendored, so no trim was needed), `Cargo.lock`, `README.md`, `LICENSE.md`, `LICENSE-MIT`,
  `LICENSE-APACHE`.
- `crates/fm-vector`, `crates/fm-transcribe`, `crates/fm-score`: `Cargo.toml`, `README.md`,
  the per-crate licence files and `src/` (minus the test data listed below). `fm-vector`
  depends on `fm-transcribe`, which depends on `fm-score`.
- `crates/readback`: `Cargo.toml` and `src/` only. It is a dev-dependency of the other crates
  (never linked into `copyist-read`); it is kept so the workspace manifest stays unmodified.

## What was left out

- `.git/`, `rust-toolchain.toml` (it pins 1.100.0 and would make rustup download that
  toolchain when cargo runs below this folder; the crates build with Rust 1.97, the
  version the Dockerfile's builder stage uses), `WHY.md`, `docs/`, `tools/`.
- Every crate's `examples/` and `tests/` (test fixtures: `.fmn` scores, a `.musicxml`, a
  small PDF).
- `crates/fm-score/src/musicxml/testdata/` (a test-only `.musicxml`). The `include_str!` /
  `include_bytes!` lines that name the left-out test files are all inside `#[cfg(test)]`
  modules, so a normal build never reads them; `cargo test` in this folder will not compile.
- No PDFs, MuseScore files, MusicXML, MIDI, audio or other music content are vendored.
  Check with:
  `find vendor/copyist -type f ! -name '*.rs' ! -name '*.toml' ! -name '*.md' ! -name 'Cargo.lock' ! -name 'LICENSE-*'`
  (the only expected hit is `crates/fm-vector/src/pictures.txt`, a glyph-shape table the
  reader compiles in).

## Refreshing the snapshot

1. Bring the fork up to date: clone https://github.com/mckoss/copyist outside this repo,
   fetch upstream (`git remote add upstream https://github.com/fermata-music/copyist && git
   fetch upstream`), fast-forward the fork's `main` to `upstream/main`, and rebase `mbbb` onto
   it (drop any of our commits upstream has taken). Run `cargo test -p fm-vector`, push both
   branches, and note `git log -1 --format='%H %cd'` for `mbbb` and for `main`. Copy from that
   clone's `mbbb` checkout (`/tmp/copyist` below).
2. Read upstream's changes since the upstream commit above (`git log 6ba6e58..upstream/main`),
   especially to
   `fm_vector::read_pdf_review`, `Review`, `Question` and `Reading`
   (`crates/fm-vector/src/review.rs`, `read.rs`), which `native/copyist-read/src/main.rs` uses.
3. Check the dependency graph: the `[dependencies]` of `crates/fm-vector/Cargo.toml` and its
   path dependencies. Vendor any new crate it needs; if a workspace member is *not* needed,
   either vendor it anyway or trim it from `members` in `Cargo.toml` and record the trim here.
4. Replace this folder's contents (keep this `SNAPSHOT.md`):
   ```bash
   U=/tmp/copyist; V=vendor/copyist
   find $V -mindepth 1 ! -name SNAPSHOT.md -delete
   cp $U/{Cargo.toml,Cargo.lock,README.md,LICENSE.md,LICENSE-MIT,LICENSE-APACHE} $V/
   for c in fm-score fm-transcribe fm-vector readback; do
     mkdir -p $V/crates/$c
     for f in Cargo.toml README.md LICENSE-MIT LICENSE-APACHE src; do
       [ -e $U/crates/$c/$f ] && cp -r $U/crates/$c/$f $V/crates/$c/
     done
   done
   rm -r $V/crates/fm-score/src/musicxml/testdata
   ```
   Then run the `find` check above and remove any new test data or music files under `src/`
   (look for new `include_bytes!`/`include_str!` targets).
5. Update the upstream commit, the fork commit and the snapshot id in this file, `SNAPSHOT`
   in `native/copyist-read/src/main.rs` and `COPYIST_SNAPSHOT` in `src/omr/copyist.js`.
6. Refresh our lockfile with the snapshot's versions:
   `cp vendor/copyist/Cargo.lock native/copyist-read/Cargo.lock && cargo build --release --manifest-path native/copyist-read/Cargo.toml`
   (cargo drops the packages we do not use and adds `copyist-read`), then confirm
   `cargo build --release --locked --manifest-path native/copyist-read/Cargo.toml` passes.
   If upstream raised `rust-version` above the Dockerfile's Rust image, bump that image tag.
7. Re-run the trial in PLAN.md 1c on the new build and compare with the previous snapshot
   before adopting it. Build the Docker image (`docker build -t mbbb .`).
