# Replay Render agent guidelines

## Documentation maintenance

- **Keep docs up to date when working on this repo.** Whenever you add or change user-facing features, CLI flags, native backends, build steps, or verified benchmarks, update the relevant docs in the same task:
  - [README.md](../README.md) — user-facing quickstart, CLI options, and headline speed numbers.
  - [docs/native-setup.md](native-setup.md) — prerequisites, build commands, renderer selection flags, and tuning overrides.
  - [docs/apple-silicon.md](apple-silicon.md) — macOS `arm64` architecture, scaling policy, benchmarks, and investigation history.
  - [docs/nvidia.md](nvidia.md) — Windows `x64` NVIDIA D3D11/NVENC architecture, handoff notes, benchmarks, and investigation history.
  - [docs/AGENTS.md](AGENTS.md) — core invariants, validation commands, and development rules.

## Core invariants

- Preserve the original game engine, Pixi renderer, shaders, controlled clock, and offline asset handling.
- When changing the exporter, verify decoded frame identity across the master and round clips, exact round PCM ranges, and continuous audio/video timing. Keep the existing image-quality gate (minimum 40 dB YUV PSNR against native renderer inputs) for native performance work.
- Add `--report` to CLI exports that feed the verification scripts.
- Client patches must fail loudly if expected source code changes.
- Git excludes downloaded game files, replay inputs, compiled native modules, installers, and generated exports.
- A failure during a full native export stops it and leaves completed rounds in place.

## Platform notes

- **Apple Silicon (macOS):** See [docs/apple-silicon.md](apple-silicon.md). Current verified multi-round pipeline uses parallel independent round sharding with hybrid CPU `x264` + HW VideoToolbox (`render-mac-parallel.mjs`), reaching **44.3× total / 51.8× render** on a 30-core M5 Ultra (solo M3 Pro checkpoint: 10.41×).
- **Windows NVIDIA:** See [docs/nvidia.md](nvidia.md). Verified baseline is **7.18×** using D3D11/NVENC with three drawing workers and a continuous audio leader (`render-windows-fast`). Windows speed work is paused unless explicitly requested.

## Desktop development and packaging

- The desktop app uses a sandboxed UI with a narrow preload bridge. The render worker uses bundled Electron in Node mode, and hidden rendering windows use normal Electron mode. Keep app resource paths and generated native loaders relative to their packages so moved builds still work.
- First-run setup uses a fresh browser session to download and verify a pinned client, then runs an offline preview before selecting it. Keep the previous cache selected if refresh fails or is cancelled. Store versioned game files, preferences, appearance imports, and decoded audio in the user's application-data directory. Keep the installed game and account separate from setup.
- Appearance imports apply to all backends, including the automatic startup check. TPSE support covers static skins, textures, rank icons, particles, the first embedded still background, and sound effect banks. Animated assets and custom music are skipped.
- Run `npm run package:desktop` to create an unsigned, installer-free app in `dist/`. Build native modules on the target platform before packaging if the app should include native acceleration. Automatic mode falls back to the bundled compatible browser when native modules are unavailable. The packaged app bundles the runtime and does not require Node, Chrome, or compiler tools on the user's machine.
- On hybrid Windows systems, the native renderer selects the NVIDIA adapter. Rerun `prepare-windows-fast` before repackaging with updated native modules. The packager rejects ANGLE and NVENC binaries that predate the adapter fix. Distribute the whole `dist/ttrm2mp4-win32-x64` folder and extract it together before launching `ttrm2mp4.exe`.
- Mac native and compatible packaged exports were exercised after moving the app to a path with spaces. Windows desktop and packaged export still need validation on Windows hardware. Release signing and automatic updates are unconfigured.

## Validation

Run the checks that cover the changed area:

```sh
npm run check
node scripts/check-gl-writers.mjs
npm run check:desktop
npm run build:desktop
npm run test:desktop-jobs
npm run test:setup
npm run test:selection
npm run test:desktop
npm run test:portable
```

The desktop export check needs a local `replay.ttrm` and prepared `client/`. Run `node scripts/check-desktop.mjs "/path/to/ttrm2mp4.app/Contents/MacOS/ttrm2mp4"` to check a packaged app. `npm run test:desktop-setup` needs `replay.ttrm` and network access to test first-run downloads, offline export, and preservation of the selected cache on cancellation.

Export with `--report` and pass the resulting JSON report to the audit scripts:

```sh
node scripts/verify-rounds.mjs output.json
node scripts/verify-av.mjs output.json
```

Verify decoded round frames against their master ranges, the canonical PCM and exact round PCM slices, and complete frame/sample counts and contiguous timestamps. Allow only final AAC packet padding. For native image checks, compare sampled decoded frames with the native renderer inputs and use a same-run capture if the opening background varies during initialization. Use listening checks when assessing perceptual audio changes.
