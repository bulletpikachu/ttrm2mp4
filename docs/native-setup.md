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

Preparation compiles the native modules and warms the cache with exact decoded browser audio samples. Each export still renders its video directly from the replay.

## Running

Use `npm run render -- example.ttrm output.mp4` for automatic selection, or invoke the platform backend directly:

- **macOS:** `npm run render-fast -- example.ttrm output.mp4`
- **Windows:** `npm run render-windows-fast -- example.ttrm output.mp4`
- **Portable browser fallback:** `npm run render -- example.ttrm output.mp4 --backend portable` (or `npm run render-portable`, which requires `--export-rounds` to save individual clips)

### Tuning and diagnostics

- **Automatic startup check:** `npm run render` runs a brief 0.1-second native test render at the requested resolution, frame rate, and appearance (and probes concurrent NVENC sessions and Media Foundation AAC on Windows). If the startup check fails, it falls back to Chrome in the CLI or bundled Electron in the desktop app. Explicit native commands fail immediately if startup fails.
- **Concurrency:** At 1080p, Windows native uses 1–3 drawing workers plus a continuous audio worker (reserving 2 GiB and budgeting 2 GiB per drawing worker). macOS uses 1 drawing worker and 1–16 x264 threads by default. Portable CPU encoding defaults to 1–8 threads. Override with `--jobs N` on Windows native or `--threads N` on macOS and portable CPU encoding (`REPLAY_X264_THREADS` also overrides the macOS thread count).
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
