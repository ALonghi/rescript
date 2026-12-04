<p align="center">
  <img src="./screenshots/logo.png" alt="Rescript logo" width="96" /><br/>
  Edit video and audio like you edit text — fully offline, on your device.
</p>

# rescript.

**✨ Try it in the browser [app.getrescript.com](https://app.getrescript.com/)** or download the [Desktop App](#download)

[![Rescript Demo](./screenshots/rescript.png)](https://getrescript.com/)

Rescript is an open-source, transcript-based media editor. Drop in a video or
audio file and it is transcribed locally with per-word timestamps and speaker
labels. Delete words in the transcript and the corresponding clip is cut from
the media. Export the final cut — without your file ever leaving your device.

## Download

<div align="center">

<a href="https://github.com/ALonghi/rescript/releases/latest/download/Rescript-mac-arm64.dmg"><img src="assets/download/download-macos-arm64.svg" alt="Download for macOS — Apple Silicon" height="48"></a> &nbsp; <a href="https://github.com/ALonghi/rescript/releases/latest/download/Rescript-linux.AppImage"><img src="assets/download/download-linux-appimage.svg" alt="Download the AppImage for Linux" height="48"></a> &nbsp; <a href="https://github.com/ALonghi/rescript/releases/latest/download/Rescript-linux.deb"><img src="assets/download/download-debian-deb.svg" alt="Download the .deb for Linux" height="48"></a>

<!--
  Intel Mac and Windows are not supported for now: those builds are not kept
  up to date. Restore these buttons once they are.
  <a href="https://github.com/ALonghi/rescript/releases/latest/download/Rescript-mac-x64.dmg"><img src="assets/download/download-macos-x64.svg" alt="Download for macOS — Intel" height="48"></a>
  <a href="https://github.com/ALonghi/rescript/releases/latest/download/Rescript-Setup.exe"><img src="assets/download/download-windows.svg" alt="Download for Windows" height="48"></a>
-->

</div>

See the [Releases](https://github.com/ALonghi/rescript/releases) page. Desktop
builds auto-update from GitHub Releases. Prefer the browser? Use the
[web app](https://getrescript.com/) — same editor, no install.

- 🔒 **Private by design** — no auth, no uploads; all media processing happens on-device
- 📝 **Word-level editing** — select words, press ⌫, the cut follows the text
- 📥 **Import your own transcript** — skip Whisper and edit with an SRT, VTT, or JSON caption file
- 📤 **Export hub** — video (MP4/WebM, 720p–4K), audio (M4A/MP3/WAV), transcript / captions (TXT/MD/DOCX/PDF/SRT/VTT/JSON, optional timestamps on documents), or NLE/DAW timeline (Resolve/Premiere/FCP/AAF/Reaper/Samplitude EDL/Blender)
- 🧹 **Filler removal** — one-click cut of "um", "uh", and similar fillers
- 🔇 **Silence removal** — one-click cut of pauses and dead air (≥0.3s)
- 🗣️ **Speaker diarization** — the transcript is grouped by speaker
- 🎬 **Timeline** — waveform, wordbar with draggable timing handles, Split,
  cut regions, playhead; scroll to zoom, side-scroll to pan
- ✂️ **Split & trim** — blade clips at the playhead; drag clip edges to refine
  cuts beyond word boundaries
- 🎯 **Word timing** — zoom in and drag a word's edges when ASR alignment is off
- 🔴 **Cut edges** — drag either edge of a cut to trim independently of Whisper
  timestamps; double-click to reset
- ⚡ **Live preview** — playback skips your cuts in real time
- 📦 **In-browser / desktop export** — frame-accurate re-encode with ffmpeg.wasm
- 🎞️ **NLE / DAW timeline export** — DaVinci Resolve / Premiere XML, Final Cut FCPXML, Pro Tools/Logic AAF, Reaper `.rpp`, Samplitude `.edl`, Blender `.blend` (Video Editing project linked to the original file; save it next to the source)
- 🎧 **Audio files** — edit podcasts, voice notes, and interviews the same way as video
- 🖥️ **Desktop app** — macOS (Apple Silicon) and Linux via Electron (signed + notarized on Mac)

## Stack

| Piece | Tech |
| --- | --- |
| App | [Next.js](https://nextjs.org) + React + TypeScript + Tailwind |
| Desktop | [Electron](https://www.electronjs.org/) + [electron-builder](https://www.electron.build/) (auto-update from GitHub Releases) |
| Transcription | [transformers.js](https://github.com/huggingface/transformers.js) running [`whisper-base_timestamped`](https://huggingface.co/onnx-community/whisper-base_timestamped) or [`whisper-small_timestamped`](https://huggingface.co/onnx-community/whisper-small_timestamped) (WebGPU with WASM fallback) in a Web Worker |
| Speaker labels | [`pyannote-segmentation-3.0`](https://huggingface.co/onnx-community/pyannote-segmentation-3.0) (ONNX) |
| Media processing | [ffmpeg.wasm](https://ffmpegwasm.netlify.app/) (multi-threaded) for audio extraction and export |
| State | zustand |

## Development

You need [Bun](https://bun.sh), Node.js 26 (`nvm use` picks it up from
`.nvmrc`; Next.js and electron-builder run on it) and `make`. Run
`make` on its own to list every target.

```bash
make setup     # install dependencies (also copies ffmpeg/onnxruntime WASM into public/vendor)
make dev       # web app with hot reload at http://localhost:3000
make desktop   # desktop app with hot reload
make check     # file length, lint, typecheck and tests
make security  # secret scan of every tracked file, supply-chain pins, dependency audit
make ci        # every check from a clean install, incl. native ffmpeg tests and builds
```

### Git hooks

`bun install` also points git at the hooks in `.githooks/`. They replace a CI
workflow, so nothing checks pull requests on GitHub: the hooks are the gate.

| Hook | Runs | Takes* |
| --- | --- | --- |
| pre-commit | `bun run check:staged`: the staged files for secrets, key and `.env` files, and large or binary files; the supply-chain pins | < 0.5s |
| | `bun run check`: file length, lint (with the security rules), typecheck, tests, in parallel | ~50s |
| pre-push | secrets, key files and large/binary files in every commit being pushed | < 0.5s |
| | `bun run check:audit`: `bun audit`, failing on high or critical advisories | < 0.5s (offline: gives up in ~3s, or 15s if the network drops packets) |
| | `bun run check:build`: typecheck, web and Electron builds, in parallel | ~7s (cold: ~30s) |

\* Warm caches on a 12-core Linux machine; a cold first run of lint takes ~30s.
Both checks run every step to the end however many fail (only the web build
is skipped when the web typecheck fails) and stay quiet unless one fails,
then print its full output. `bun run check <filter>` runs only the steps whose
name or test group matches (`bun run check test:audio lint`), and
`bun run check --list` lists them.

Each piece also runs on its own: `check:staged`, `check:secrets` (every
tracked file), `check:supply-chain`, `check:audit`, or all of the security
checks with `check:security`.

- **Secrets** are found by [secretlint](https://github.com/secretlint/secretlint)
  with its recommended rules plus Sentry tokens and DSNs, PEM keys and literal
  values for the release credentials (`.secretlintrc.json`). It runs locally;
  nothing is uploaded. A false positive can be silenced on its line with a
  `secretlint-disable-line` comment, and test data that has to look like a
  secret goes in `tests/fixtures/`, which is exempt from the secret, size and
  binary checks. Files over 2 MiB, and binaries other than images, fonts and
  the AAF/Blender scaffolds, are refused (`scripts/check-files.mjs`).
- **Supply chain** (`scripts/check-supply-chain.mjs`): the native ffmpeg stays
  pinned to a release and SHA-256 digests, dependencies come only from the npm
  registry with integrity hashes, GitHub Actions are pinned to commit SHAs, and
  nothing pipes a download into a shell.
- **Dependency audit** (`scripts/audit-deps.mjs`) needs the network. Offline it
  warns and lets the push through; run `bun run check:audit` later. Advisories
  that can't be fixed yet and don't apply are listed, with the reason, in
  `scripts/audit-allowlist.json`.
- **Lint** includes `eslint-plugin-security`, `eslint-plugin-no-unsanitized`
  and Electron rules for `electron/` (insecure `webPreferences`, window-open
  handlers, `shell.openExternal`, and so on); see `eslint.config.mjs`.
  Suppress a false positive with
  `// eslint-disable-next-line <rule> -- <why it's safe>`.

To skip a hook once, pass `--no-verify` (`git commit --no-verify`,
`git push --no-verify`). The pre-push scan still checks commits made that way
before they leave your machine, unless the push skips it too.

### Run the latest desktop app locally

```bash
make latest    # pull the current branch (main for the latest), rebuild, and install the app
```

That builds the app for your machine only (`make app`, into `dist/`) and
installs it (`make install`): on macOS into `/Applications`, on Linux as an
AppImage you run from `dist/`. Builds from source get an ad-hoc signature
instead of an Apple one, which is enough to run them on the Mac you built them
on. They don't auto-update, so run `make latest` again to get newer changes.
Desktop builds run on macOS (Apple Silicon) and Linux.

Everything runs on your machine rather than in Docker: the desktop app is a GUI
that a container can't show on macOS, and the web app relies on your
browser's WebGPU either way.

No source file may be longer than 750 lines: `bun run check` fails on one
that is. Split a file that outgrows the limit by responsibility. A few older
files are grandfathered and may only shrink. [CLAUDE.md](./CLAUDE.md) has the
rule, the reasoning and how to split (it's written for people and AI agents
alike; [AGENTS.md](./AGENTS.md) points to it), and
[docs/file-length-split-plan.md](./docs/file-length-split-plan.md) proposes
how to break up the grandfathered files.

For desktop packaging, signing, and cutting releases, see
[RELEASING.md](./RELEASING.md).

## How it works

[![Rescript Promo](./screenshots/rescript-2.png)](https://getrescript.com/)

1. **Extract** — ffmpeg.wasm decodes the audio track to mono 16 kHz PCM.
2. **Transcribe** — Whisper runs in a Web Worker with `return_timestamps: "word"`,
   streaming text as it goes; pyannote assigns a speaker to every word.
   Choose **Whisper Base**, **Whisper Small**, or **Import transcript**
   (SRT / VTT / JSON) on the homepage.
3. **Edit** — deleting words produces "cut ranges" of the original media. The
   preview player skips them in real time and the timeline shows them in red.
   **Remove fillers** cuts every detected "um" / "uh" / etc. in one click.
   **Remove silences** cuts pauses and dead air of 0.3s or longer.
4. **Export** — the kept ranges are trimmed and concatenated with an ffmpeg
   filter graph and re-encoded (`libx264`/`aac`), so cuts are word-accurate.

## Browser support

A Chromium-based browser is recommended for the web app. It requires
`SharedArrayBuffer` (served with COOP/COEP headers) and uses WebGPU for
inference when available, falling back to WASM otherwise. The desktop app
bundles Chromium via Electron and sets the same isolation headers on its
`app://` protocol.

## Telemetry

Rescript sends no usage statistics or analytics. The only thing it can report
is crashes, to Sentry, and only in builds made with a Sentry DSN
(`SENTRY_DSN`); a crash report carries a stack trace, the app version, and the
platform. You can turn crash reports off in **Settings → Privacy → Help
improve the app**, which stops them immediately and permanently on that install.

## License

Copyright (c) 2026 Wassim Gharbi and Rescript contributors.

Licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).
You may use, modify, and share Rescript for noncommercial purposes only, and
you must retain the required copyright notice. Commercial use (including
reselling or redistributing the software for a fee) is not permitted under
this license. Contact the author for commercial licensing.

Prior releases published under the MIT License remain available under MIT for
those versions only.

---

[![License: PolyForm Noncommercial](https://img.shields.io/badge/license-PolyForm%20Noncommercial-111?style=flat-square)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-Web%20·%20macOS%20·%20Linux-111?style=flat-square)](#download)
[![Electron](https://img.shields.io/badge/Electron-42-111?style=flat-square&logo=electron&logoColor=9FEAF9)](https://www.electronjs.org/)
[![Latest release](https://img.shields.io/github/v/release/ALonghi/rescript?label=latest%20release&sort=semver&style=flat-square&color=111)](https://github.com/ALonghi/rescript/releases/latest)
