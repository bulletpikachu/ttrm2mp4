# Native renderer setup

Build the native backend once to enable hardware-accelerated rendering on supported platforms. Use the full dependencies (`npm ci`) and prepare the local TETR.IO client before building either native backend.

## Prerequisites

- **Apple Silicon (macOS):** Node.js 22+ and Xcode Command Line Tools.
- **Windows x64 (NVIDIA):** Node.js 22+, an NVIDIA NVENC-capable GPU, Visual Studio C++ Build Tools, and the Windows SDK.

## Build and prepare

```sh
npm ci
npm run prepare-client -- example.ttrm

# Apple Silicon macOS
npm run prepare-fast -- example.ttrm

# Windows x64 with NVIDIA NVENC
npm run prepare-windows-fast -- example.ttrm
```

Preparation compiles the native modules (including `angle-surface`, `x264-surface-encoder`, `vt-surface-encoder`, and `audio-mixer` on macOS) and warms the cache with exact decoded browser audio samples. Each export still renders its video directly from the replay.

## Running

Use `npm run render -- example.ttrm output.mp4` for automatic selection, or invoke the platform backend directly:

- **macOS:** `npm run render-fast -- example.ttrm output.mp4`
- **Windows:** `npm run render-windows-fast -- example.ttrm output.mp4`
- **Portable browser fallback:** `npm run render -- example.ttrm output.mp4 --backend portable` (or `npm run render-portable`, which requires `--export-rounds` to save individual clips)

### Tuning and diagnostics

- **Automatic startup check:** `npm run render` runs a brief 0.1-second native test render at the requested resolution, frame rate, and appearance (and probes concurrent NVENC sessions and Media Foundation AAC on Windows). If the startup check fails, it falls back to Chrome in the CLI or bundled Electron in the desktop app. Explicit native commands fail immediately if startup fails.
- **Concurrency:**
  - **Apple Silicon (macOS):** Multi-round exports automatically shard across 2–6 independent workers scaled by CPU cores and RAM across M1–M5 Macs, pairing CPU `x264` workers with hardware VideoToolbox H.264 workers (`vt-surface-encoder.node`) and parallel gapless AAC muxing. Single-player, single-round, preview (`--duration`, `--round`), profiled, and low-RAM 4K exports automatically use the solo 1-worker path. Override with `--threads N` (`REPLAY_X264_THREADS`), `REPLAY_MAC_HYBRID=0` (pure `x264`), or `REPLAY_MAC_SOLO=1` (solo single worker). See [apple-silicon.md](apple-silicon.md) for the full M1–M5 scaling table.
  - **Windows (NVIDIA):** At 1080p, Windows native uses 1–3 drawing workers plus a continuous audio worker (reserving 2 GiB and budgeting 2 GiB per drawing worker). Override with `--jobs N`. See [nvidia.md](nvidia.md).
  - **Portable fallback:** CPU encoding defaults to 1–8 threads; override with `--threads N`.
- **Windows flags:** `--rounds` supports native Windows exports; `--duration` and `--round` use the portable backend under automatic selection.
- **Portable encoder flags:** `--encoder hardware` requires working browser hardware H.264 encoding, `--encoder ffmpeg` forces CPU x264, `--software` switches WebGL to software rendering, and `--chrome PATH` specifies a nonstandard Chrome location for both preparation and rendering.

## Windows build overrides

Windows source builds locate Visual Studio through `vswhere` under Program Files and discover the Windows SDK through the environment or registry. Nonstandard installations can set:

- `REPLAY_VSWHERE`
- `REPLAY_MSVC_ROOT`
- `REPLAY_WINDOWS_SDK`
- `REPLAY_WINDOWS_SDK_VERSION`
- `REPLAY_DELAY_LOAD_HOOK`

## Storage notes

- Keep the replay, cached client, and dependencies fully downloaded locally, and write outputs outside cloud-synced folders for consistent performance. Working media files use system scratch space.
- The official TETR.IO DMG is a wrapper for the online game; always use `prepare-client` to prepare the pinned offline client.
