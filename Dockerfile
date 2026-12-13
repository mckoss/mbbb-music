# Production image for Railway. Railway builds this Dockerfile automatically
# (a root Dockerfile takes precedence over its default builder), so every
# system tool the app needs is installed here, in the repo, not by hand:
#   - LilyPond (lilypond, musicxml2ly) for the LilyPond master pipeline
#   - Ghostscript (gs), which cuts an encrypted combined PDF into its parts
#     (src/omr/split-parts.js); LilyPond needs it too
#   - MuseScore Studio 4.7.7 (opens 4.6.x scores), run headless under Xvfb via
#     the /usr/local/bin/mscore wrapper; MSCORE_BIN points the app at it
#   - unzip, used when building score parts
#   - fluidsynth + the MuseScore_General sampled General MIDI sound set (MIT;
#     only the sound file, no MuseScore program) + lame, which render the
#     LilyPond pipeline's MIDI to full-band MP3s (src/lilypond/pipeline.js);
#     FluidR3 stays installed as the fallback sound set
#   - Audiveris 5.11 (optical music recognition, bundles its own Java runtime;
#     needs libgtk-3 even headless) and Tesseract English data, for draft
#     masters of PDF-only songs (src/omr)
#   - copyist-read, our CLI around the copyist PDF music reader (Rust), built
#     in the Rust stage below from native/copyist-read, whose Cargo.toml pins
#     our fork of copyist (github.com/mckoss/copyist) at an exact commit;
#     COPYIST_BIN points at it
# Keep the cloud dev environment's setup script in step with this file.

FROM node:24.22.3-bookworm-slim AS node

# copyist-read, built reproducibly from the committed Cargo.lock: the copyist
# crates come from our fork's git repository at the commit the lock records.
# Bookworm's glibc (2.36) is older than Ubuntu 24.04's, so the binary runs in
# the final image.
FROM rust:1.97.0-slim-bookworm AS copyist
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV CARGO_NET_GIT_FETCH_WITH_CLI=true
COPY native/copyist-read native/copyist-read
RUN cargo build --release --locked --manifest-path native/copyist-read/Cargo.toml \
      --target-dir /tmp/copyist-target \
 && install -m 0755 /tmp/copyist-target/release/copyist-read /usr/local/bin/copyist-read

FROM ubuntu:24.04 AS base
ENV DEBIAN_FRONTEND=noninteractive
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip lilypond ghostscript \
      fluidsynth musescore-general-soundfont fluid-soundfont-gm lame libgtk-3-0t64 \
      xvfb xauth fonts-dejavu-core \
      libegl1 libopengl0 libgl1 libxkbcommon0 libxkbcommon-x11-0 libfontconfig1 \
      libasound2t64 libpulse0 libpipewire-0.3-0t64 libnss3 libjack-jackd2-0 \
      libxcb-cursor0 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 \
      libxcb-render-util0 libxcb-xinerama0 libxcb-shape0 \
 && rm -rf /var/lib/apt/lists/*

ARG MUSESCORE_URL=https://github.com/musescore/MuseScore/releases/download/v4.7.7/MuseScore-Studio-4.7.7.261109195-x86_64.AppImage
RUN mkdir -p /opt/musescore && cd /opt/musescore \
 && curl -fsSL -o ms.AppImage "$MUSESCORE_URL" \
 && chmod +x ms.AppImage && ./ms.AppImage --appimage-extract >/dev/null \
 && rm ms.AppImage
ARG AUDIVERIS_URL=https://github.com/Audiveris/audiveris/releases/download/5.11.0/Audiveris-5.11.0-ubuntu24.04-x86_64.deb
ARG TESSDATA_URL=https://raw.githubusercontent.com/tesseract-ocr/tessdata/4.1.0/eng.traineddata
RUN curl -fsSL -o /tmp/audiveris.deb "$AUDIVERIS_URL" \
 && dpkg-deb -x /tmp/audiveris.deb / && rm /tmp/audiveris.deb \
 && mkdir -p /root/.config/AudiverisLtd/audiveris/tessdata \
 && curl -fsSL -o /root/.config/AudiverisLtd/audiveris/tessdata/eng.traineddata "$TESSDATA_URL"
COPY scripts/mscore-headless.sh /usr/local/bin/mscore
COPY --from=copyist /usr/local/bin/copyist-read /usr/local/bin/copyist-read
ENV MSCORE_BIN=/usr/local/bin/mscore XDG_RUNTIME_DIR=/tmp/runtime-root \
    SOUNDFONT_PATH=/usr/share/sounds/sf3/MuseScore_General_Full.sf3 \
    AUDIVERIS_BIN=/opt/audiveris/bin/Audiveris \
    COPYIST_BIN=/usr/local/bin/copyist-read
# Fail the build if any pipeline tool cannot run.
RUN lilypond --version | head -1 && gs --version && mscore --version \
 && fluidsynth --version | head -1 && lame --version | head -1 && test -s "$SOUNDFONT_PATH" \
 && "$AUDIVERIS_BIN" -help | grep -q Syntax && echo "Audiveris OK" \
 && printf 'not a pdf' > /tmp/not.pdf \
 && { "$COPYIST_BIN" /tmp/not.pdf /tmp/not.musicxml > /tmp/copyist.out; test $? -eq 3; } \
 && grep -q '"ok":false' /tmp/copyist.out && rm /tmp/not.pdf /tmp/copyist.out \
 && echo "copyist-read OK"

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM base
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
CMD ["npm", "start"]
