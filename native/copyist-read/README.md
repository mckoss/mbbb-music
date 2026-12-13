# copyist-read

The server's command-line wrapper around the open-source PDF music reader
**copyist** (Rust, `MIT OR Apache-2.0`): `copyist-read PART.pdf OUT.musicxml`
reads an engraved part from the PDF's vectors, writes its MusicXML, and prints
one JSON line (`src/main.rs` documents it). The Dockerfile's `copyist` stage
builds it into the image as `/usr/local/bin/copyist-read` (`COPYIST_BIN`).

| | |
|---|---|
| Upstream | https://github.com/fermata-music/copyist |
| Our fork | https://github.com/mckoss/copyist, branch `mbbb` = upstream + one commit per fix of ours |
| Pinned | `rev` of `fm-vector` in `Cargo.toml` (and `Cargo.lock`); its short form is `SNAPSHOT` in `src/main.rs` and `COPYIST_SNAPSHOT` in `src/omr/copyist.js` |

Nothing of copyist is copied into this repository: Cargo fetches the fork at
the pinned commit, so the build is reproducible and the reader never changes
under us.

## Our fixes on `mbbb`

Each is a commit on `mbbb` with its tests, and also a branch of its own off
upstream `main` (`fix/<name>`), ready to offer upstream as a pull request. When
upstream takes one, drop its commit from `mbbb` at the next rebase.

1. `fix/stroked-multi-rest` — a multi-bar rest whose thick bar is *stroked* (not
   filled) was missed; the words over it stay on its first bar and a rehearsal
   mark at its end moves to its last bar.
2. `fix/text-between-systems` — text between two systems was read twice, as
   lyrics of the system above and words over the one below.
3. `fix/grace-in-cue-passage` — a bar set small all through (a cue passage) was
   read as grace notes; now notes are grace notes only when smaller than the
   bar's own biggest heads.
4. `fix/legacy-repeat-dots` — a legacy font's (Opus Special's) dots one over
   the other by a barline, beside no note, are a repeat sign's, not staccato.
5. `fix/opus-text-metronome` — the note of a metronome mark set in Opus Text
   (`q = 180`) was dropped; it is read as the mark's beat unit and tempo.
6. `fix/opus-grace-slash` — the stroke through a grace note's stem set as an
   Opus Special glyph (private code U+F0DE) is read as the stroke, so the grace
   is slashed (`<grace slash="yes"/>`).

## Fixing a copyist bug

Fix it **in the fork**, never here:

```bash
git clone https://github.com/mckoss/copyist && cd copyist
git checkout -b fix/<name> main          # off upstream's commit
# edit, add tests; cargo test -p fm-vector
git checkout mbbb && git rebase fix/<name>   # or cherry-pick the fix onto mbbb
git push origin fix/<name> mbbb
```

Then move the pin here: set `rev` in `Cargo.toml` to the new `mbbb` commit,
put the same commit in the three `source = "git+…"` lines of `Cargo.lock`
(`fm-vector`, `fm-transcribe`, `fm-score`; `cargo update -p fm-vector` also
works but may bump unrelated crates), check with `cargo build --release
--locked`, and put the short commit in `SNAPSHOT` (`src/main.rs`) and
`COPYIST_SNAPSHOT` (`src/omr/copyist.js`), so every part is read again.
Check the image still builds (`docker build -t mbbb .`).

## Taking upstream updates

Fetch upstream in the fork (`git remote add upstream
https://github.com/fermata-music/copyist`), fast-forward `main`, rebase `mbbb`
onto it (dropping fixes upstream has taken), run `cargo test -p fm-vector`,
push both, re-run the PLAN.md 1c trial, then move the pin as above.

In a cloud dev container, `cargo` needs the proxy's CA to fetch the fork:
`CARGO_NET_GIT_FETCH_WITH_CLI=true` makes it use the system `git`, which already
trusts it.
