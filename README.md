# ttrm2mp4

[![Release](https://img.shields.io/github/v/release/bulletpikachu/ttrm2mp4)](https://github.com/bulletpikachu/ttrm2mp4/releases)
[![License](https://img.shields.io/github/license/bulletpikachu/ttrm2mp4)](LICENSE)

`ttrm2mp4` renders TETR.IO single-player replays (`.ttr`) and two-player matches (`.ttrm`) to MP4 using TETR.IO's native engine and a WebGL renderer, preserving the original visuals, effects, audio, custom settings (`.ttc`), and TETR.IO PLUS packs (`.tpse`). 

![ttrm2mp4 desktop interface](docs/desktop-menu.jpg)

## Desktop app

Download a [prebuilt app](https://github.com/bulletpikachu/ttrm2mp4/releases), or run from source with Node.js 22 or newer:

```sh
npm ci
npm run desktop
```

Run `npm run package:desktop` to build a standalone app in `dist/`.

Click **Set up & render** on first use to download the game files. This requires an internet connection. No internet connection is needed for later exports.

Use **Import appearance** to load TETR.IO settings (`.ttc`) or a TETR.IO PLUS pack (`.tpse`). Static skins, textures, rank icons, particles, still backgrounds, and sound effect banks are supported; animated assets and custom music are skipped.

## Command line

Install Node.js 22 or newer and Google Chrome. Run `prepare-client` once while online to download the game files.

```sh
npm ci --omit=dev
npm run prepare-client -- example.ttrm
npm run render -- example.ttrm output.mp4
```

The default is 1080p at 60 fps. For multi-round renders, the command saves the main MP4 and writes individual clips to `output-rounds/` as they finish.

```sh
npm run render -- example.ttrm highlights.mp4 --rounds 1,3,5
npm run render -- --help
```

Selected rounds play in match order, and individual clips keep their original round numbers. Pass `--appearance <file>` to apply a `.ttc` or `.tpse` file.

## Hardware-accelerated rendering

`ttrm2mp4` uses native GPU rendering and encoding to speed up exports. When a native backend isn’t available, it automatically falls back to Chrome (or bundled Electron in the desktop app).

- **Apple Silicon (macOS):** Accelerated with **Metal**, reaching **10.4× real-time** on an M3 Pro and **25.0× real-time** on an M5 Ultra at 1080p60.
- **Windows (NVIDIA):** Accelerated with **Direct3D 11** and **NVENC**, reaching **7.2× real-time** at 1080p60 on an RTX 2060.
- **Windows (AMD):** Native AMD acceleration is not currently supported.

See [docs/native-setup.md](docs/native-setup.md) for native setup instructions.

---

`ttrm2mp4` is an unofficial tool and is not affiliated with TETR.IO or osk.
