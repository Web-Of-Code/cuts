# Cuts

Slices clips without re-encoding. Every frame stays as recorded.

**Download:** [latest release](https://github.com/Web-Of-Code/cuts/releases/latest) · **Platform:** Windows · **Licence:** MIT · **More apps:** [Web of Code](https://github.com/Web-Of-Code)

> The Windows builds are not code-signed yet. If SmartScreen warns, choose **More info**, then **Run anyway**.

A small Windows video editor that slices clips without converting them. Exports copy the original video and audio data, so every frame stays exactly as it was recorded. Built for footage from the DJI Mini 3, Action 2, and Pocket 2.

## How to use it

1. Drag in one or more videos, or press `Ctrl+O`. Split recordings open in name order.
2. Move the playhead and press `S` to slice. Slices land on the nearest keyframe, shown as a dashed yellow line.
3. Press `X` on any section you don't want. Playback skips removed sections.
4. Choose **Separate files** or **Join into one**, then press **Export**.

Your source files are never changed, and existing files are never overwritten. Exports are named `DJI_0001_cut01.MP4` or `DJI_0001_joined.MP4`.

## Export options

Open **Options** above the Export button. None of these re-encode anything, except frame-accurate cuts.

- **File type:** keep the source container, or move between MP4 and MKV. Cuts refuses, and says why, when a codec can't go into the other container.
- **Rotation:** sets the rotation flag players read (MP4 and MOV only). The picture data is not changed.
- **Chapters:** when joining, adds a chapter at each source file or at each clip.
- **Remove audio:** leaves every audio track out.
- **Frame-accurate cuts (smart cut):** slices and in/out marks land on the exact frame under the playhead instead of the nearest keyframe. Only the frames between a slice and the next keyframe are re-encoded, with the source's codec, profile, level, pixel format and colour settings; everything else is copied byte for byte. This also keeps the frames a lossless slice at an open-GOP keyframe would lose. MP4 and MOV files with H.264 or H.265 video only. Off-keyframe slices show as dashed amber lines, with a shaded band over the frames they re-encode. Turning the option off with such slices in place blocks export and offers **Snap to keyframes**.

**Split** in the toolbar slices the current video at keyframes so that every part stays under a length or size, such as 60 s, 4 GB, or 25 MB. The slices are ordinary slices you can review and undo before exporting.

After every export, Cuts compares each exported video frame with the source and shows "Verified: N / N frames identical", or a warning if anything differs. After a smart cut, re-encoded frames are counted separately and never called identical.

If Cuts closes unexpectedly, it offers to restore your files, slices, and export settings the next time it starts. Files that changed or went missing in the meantime are skipped.

## Editing aids

- **Timeline lanes:** under the thumbnails, a motion strip (brighter means more motion or detail, read from the size of each video frame) and the audio waveform. Files without audio show no waveform.
- **Suggest:** finds black frames, silence and stretches with little motion. Suggestions show as amber bands on the timeline and in a list under the clips. Accept removes the section (snapped to keyframes, one undo step); dismiss hides it. Finding black frames and silence reads the whole video once, so it shows progress and can be cancelled. It never runs during an export.
- **In and out:** `I` and `O` mark the nearest keyframe. Once both are set, only the range between them is kept.
- **Shuttle and speed:** `J`, `K`, `L` and a speed menu next to the timecode. Playback skips removed sections in both directions.

## Language

The interface is available in English, French, and Spanish. Pick one with the selector in the title bar. Cuts remembers your choice; the first time, it follows your system language and falls back to English.

## Shortcuts

| Key | Action |
|---|---|
| `Space` | Play or pause |
| `S` | Slice at the nearest keyframe |
| `X`, `Delete`, or `Backspace` | Remove or restore the current section |
| `M` | Remove the slice nearest the playhead |
| `I` / `O` | Mark in or out; with both set, keep only that range |
| `Esc` | Clear the in and out marks |
| `J` / `K` / `L` | Shuttle back, pause, play (press again to go faster) |
| `Left` / `Right` | Move one frame |
| `Shift+Left` / `Shift+Right` | Move one second |
| `Up` / `Down` | Previous or next keyframe |
| `Home` / `End` | Start or end of the video |
| `+` / `-`, or `Ctrl+wheel` | Zoom the timeline |
| `Ctrl+Z` / `Ctrl+Y` | Undo or redo |
| `Ctrl+O` / `Ctrl+E` | Open or export |

## What to expect

- **Cuts land on keyframes.** That's what makes them lossless. With frame-accurate cuts on, they land on any frame and only the frames up to the next keyframe are re-encoded.
- **Joining needs matching footage.** Codec, resolution, frame rate, and audio format must match. Cuts tells you which setting differs if they don't.
- **Camera data tracks aren't copied.** Video, audio, and file metadata are kept, but telemetry tracks such as DJI flight data are left out of exports.
- **Some files use a preview copy.** If your PC can't play a format, Cuts makes a temporary lower-resolution copy for the preview only. Exports always use the original.
- **MP4 and MOV open instantly.** Cuts reads their built-in frame index. Other formats, such as MKV and TS, play right away while keyframes are found in the background. Reopened files load from a cache.

## Open from Explorer

The installer adds **Open with Cuts** to the right-click menu for MP4, MOV, M4V, MKV, TS, MTS and M2TS files. Your default app for those types doesn't change. Selecting several files opens them all in one Cuts window.

## Command line

Cuts can split and cut without opening a window. Run `cuts.cmd` from the `resourcesin` folder inside the Cuts installation folder (add that folder to PATH to type just `cuts`).

```bash
cuts --split 60s clip.mp4
```

```bash
cuts --split 4GB --out D:parts clip.mp4
```

```bash
cuts --cut 0:10-0:25,1:00-end --join clip.mp4
```

Cuts move to the nearest keyframe unless you add `--smart`. Other options: `--mute`, `--container mp4|mkv`, `--no-verify`. Every export is verified frame by frame, as in the app. Run `cuts --help` for the full list. Exit codes: 0 done, 1 failed, 2 bad arguments, 3 verification found differences.

## Licences

Cuts runs FFmpeg and FFprobe (GPL v3) as separate programs. Click the Cuts logo in the title bar for the version and the licence notices. The notices, the licence text and the links to the corresponding source are in `resourceslicenses` in the installation folder, and the installer shows them before installing.

## Development

Requires Node.js 22. `npm install` also downloads the matching `ffprobe` into `vendor/`.

```bash
npm install
```

```bash
npm start
```

```bash
npm test
```

```bash
npm run dist
```

`npm test` checks that exported packets are byte-identical to the source and that audio stays in sync. `npm run dist` writes the installer and portable app to `dist/`. Builds are unsigned unless a code-signing certificate is set: put the .pfx path (or base64) in `CSC_LINK` and its password in `CSC_KEY_PASSWORD` before `npm run dist`. To place the window for testing, start with `--window=x,y,width,height`; `--profile=<folder>` keeps settings, cache and session in that folder. To rebuild the icons from `logo-source.png`, run `npm run icons`, which needs Python and Pillow.
