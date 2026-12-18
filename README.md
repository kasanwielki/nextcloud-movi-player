# Nextcloud Movi Player

A Violentmonkey userscript that upgrades the Nextcloud Files video viewer with a better player for MKV/MP4 files, including **audio track selection** and surround-to-stereo downmix.

It combines two playback engines:

- **Native `<video>`** for smooth, hardware/system-accelerated video decoding (including HEVC on Firefox).
- **[movi-player](https://github.com/MrujjwalG/movi-player)** (WebAssembly/FFmpeg + WebCodecs) in **audio-only** mode for formats browsers cannot decode natively, such as AC3, EAC3 and DTS.

The native video follows the decoded movi audio track, so the video picture stays smooth while you can switch between language tracks.

## Features

- Works inside the Nextcloud Files viewer modal (no server changes).
- Plays MKV and MP4 through the same interface.
- Lists embedded audio tracks and lets you switch between them on the fly.
- Remembers your preferred audio language/track between videos.
- Forces surround audio (e.g. 5.1 / 6-channel AC3/DTS/EAC3) to a stereo output.
- Fits the player to the available viewer window; supports fullscreen.
- Play/pause, seeking, volume and mute controls with auto-hiding controls.
- Keyboard shortcuts:
  - `Space` / `K` – play/pause
  - `←` / `→` – seek by 5 seconds
  - `↑` / `↓` – volume
  - `M` – mute
  - `F` – fullscreen
  - `Esc` – leave fullscreen / let Nextcloud close the viewer
- Fallback to the original Nextcloud player if a file cannot be opened.
- Debug panel is **off by default**. To enable it, set `DEBUG_PANEL = true` in the script:
  ```js
  const DEBUG_PANEL = false; // set to true to enable the debug panel and logs
  ```
  The draggable `NC Movi debug` panel shows playback state, seek progress, audio tracks, sync, network and buffer health. Use `logs` to cycle log levels and `pause` to freeze updates. When enabled, the panel mirrors its text (including media URLs) to `#nc-movi-debug-mirror` in the page DOM.

## Changelog

### 0.4.13

- **Audio/video synchronization:** audio is the master clock; native video follows decoded audio, small drift is corrected with playback-rate nudges, and large drift is realigned without rewinding or looping frames when the tab returns while the audio clock is still catching up.
- **Background playback:** playback continues when switching tabs or windows, including finishing a seek in a hidden tab using audio alone. The picture catches up when the tab returns, and manual pause is preserved.
- **Seek accuracy:** the target frame is held until the new audio position is ready; a buffering message appears after 0.5 s, and Play retries after a failure or 15 s timeout.
- **Instant audio track/language switching:** the newly selected track reloads at the current video position without needing to pause or seek manually.
- **Better error handling:** stale seek clocks are ignored, blocked audio contexts are handled, and terminal player errors allow immediate retry.
- **English player UI** with clear play, mute, audio track and fullscreen labels.

## Requirements

- Firefox with [Violentmonkey](https://violentmonkey.github.io/) installed.
- Access to the jsDelivr CDN for the `movi-player` dependency (or self-host it and change the `@require` line).
- The script **must run in Violentmonkey's content context**: the metadata contains `@inject-into content`. Nextcloud sends a strict Content-Security-Policy header that blocks WebAssembly in the page context; running in the content sandbox avoids that restriction. Do not remove `@inject-into content`.
- A Nextcloud instance using the Files viewer route `/apps/files/...`.

## Installation

1. Install Violentmonkey in Firefox.
2. Open the raw `nextcloud-movi.user.js` URL (for example from GitHub) and click **Install** in Violentmonkey.
   - If you prefer, create a new userscript in Violentmonkey and paste the file contents.
3. **Restrict the script to your own Nextcloud instance.** The public file intentionally uses broad generic match patterns:
   ```js
   // @match        *://*/apps/files/*
   // @match        *://*/apps/files*
   ```
   Replace them with your Nextcloud host before daily use, for example:
   ```js
   // @match        https://nextcloud.example.com/apps/files/*
   // @match        https://nextcloud.example.com/apps/files*
   ```
   This prevents the script from loading on unrelated sites.
4. Open Nextcloud Files, open a video file, and wait for the player to load.

### Updating

Relevant settings and metadata:

- Script version: `0.4.13`
- Audio preference storage key: `nc-movi-audio-pref` (stored locally by Violentmonkey)
- No analytics, telemetry or data collection.

## First Play / Audio Unlock

Browsers block audio until you interact with the page. When autoplay with sound is blocked:

- playback waits paused,
- a big **▶** button and the hint **“Kliknij ▶, aby odtworzyć z dźwiękiem”** appear,
- click the player once. This unlocks the AudioContext and starts both native video and movi audio together.

If you selected a track and the picture is playing while the debug panel (when enabled) shows `audioRuntime: blocked=true ... ctx=suspended`, click the player once to unlock audio.

## How It Works

The player is **hybrid**: one engine renders the picture, while a second engine decodes and plays the sound. They work on the same file, but only the audio engine produces sound.

### Two playback engines

- **Native `<video>` — picture only.** The Nextcloud viewer's original `<video>` is detected and hidden (kept in the DOM so the viewer lifecycle and next/previous navigation keep working). A private shadow-DOM overlay is mounted on top with its own native `<video>`, always muted, which renders the picture at full available size (`object-fit: contain`). Video decoding therefore stays hardware/system-accelerated and inside the browser (for example HEVC in Firefox).
- **movi-player — sound only.** A single `MoviPlayer` instance runs with `audioOnly: true` and no canvas renderer. It demuxes the container, exposes the audio-track list, decodes the selected track with FFmpeg/WASM + WebCodecs (including formats browsers cannot decode natively, such as AC3, EAC3 and DTS), forces surround audio to stereo, and outputs sound through Web Audio. It also handles audio track selection, volume, mute and the playback clock.
- Both engines fetch the same source URL independently via HTTP Range requests; the muted video never outputs sound. The custom UI and keyboard shortcuts control both paths together.

### Audio/video synchronisation

- **Movi's decoded audio is the master clock; the native video follows it.** During playback a 250 ms sync tick compares the native video position with Movi's audio clock.
- Small drift (about 60–350 ms) is corrected by temporarily nudging the native video's `playbackRate` by ±3% (0.97× or 1.03× of the selected base rate). Once the clocks are close again, the normal playback rate is restored.
- Large drift (over about 350 ms) hard-aligns the native video's `currentTime` to the audio clock.
- If the native picture gets ahead of a lagging or stalled audio clock (for example after returning to the tab), the script holds/pauses the native video and waits for the audio clock to catch up instead of seeking backwards repeatedly. This prevents the picture from rewinding or looping while audio settles.
- Playback starts only after Movi has a healthy audio buffer; the picture is then aligned to the audio clock and started. If the browser blocks the AudioContext under its autoplay policy, both paths wait paused until the Play button provides a user gesture.
- Manual pause stops both engines, and the synchroniser does not restart the native video unless Movi's playback is intended to be running.

### Seeking, track switching and background playback

- **Seeking:** both engines pause and the native video shows the target frame. Movi seeks to the same target while its output is held silent; in a visible tab the player waits for the native frame and a healthy audio buffer at the target before starting both together. A buffering message appears after 0.5 s; on failure or after 15 s, Play retries the same target. Seeking while paused preserves the pause.
- **Audio track switching:** selecting a track calls Movi's `selectAudioTrack`, waits for the new decoder to finish asynchronous configuration, re-seeks Movi at the current video position to discard retained PCM, reapplies the stereo downmix, and lets the native picture follow the new audio clock. No manual pause or seek is needed.
- **Background playback:** Movi's background playback is enabled, so audio can keep playing while the tab or window is hidden. The native video may be throttled or stop presenting frames; on returning to the tab, the picture is aligned back to the audio clock only if playback is still intended. A seek started in a hidden tab can finish using audio alone.
- **Fallback:** if the native video element cannot load a file, the script falls back to the original Nextcloud player and shows a short toast.

## Compatibility & Limitations

- Primarily tested with Firefox + Violentmonkey + Nextcloud's Files viewer modal.
- Video decoding relies on the browser's native `<video>` support; audio decoding relies on movi-player's FFmpeg/WASM engine.
- Embedded subtitle tracks are not exposed in the custom UI yet (audio tracks only).
- The script assumes the Nextcloud viewer DOM (`.viewer__file`, `.viewer__file-wrapper`, `#viewer`). Major Nextcloud viewer UI rewrites may require selector updates.
- Playback continues when switching tabs or windows. A hidden tab can finish a seek using audio alone. When the tab becomes visible, the picture catches up to the audio clock. Manual pause is preserved. Browser or device power-saving policies may still suspend playback.
- Some files may require clicking the play button once to satisfy browser autoplay policies.
- No server-side transcoding is performed; the original file is fetched via HTTP Range requests from your Nextcloud.

## Troubleshooting

- **Player is not visible:** make sure the script is enabled for your Nextcloud host, `@inject-into content` is present, and the Nextcloud tab was reloaded after updating the script.
- **No sound but picture plays:** click the player once (audio gesture unlock), confirm your system output/volume is not muted, and optionally enable `DEBUG_PANEL` to check the `audioRuntime` line for `ctx=running` and `audioPlaying=true`.
- **Audio track selection:** the dropdown appears only when the file has more than one audio track. Track languages/labels/codecs/channels are shown.
- **Stutter / buffering:** enable `DEBUG_PANEL = true` and inspect the debug panel or `#nc-movi-debug-mirror`. If `deliveryStarved=true`, check network throughput.
- **Fallback to Nextcloud player:** with `DEBUG_PANEL = true`, the debug log contains `fallback to native player` and the failed source URL.

## Credits

- **[movi-player](https://github.com/MrujjwalG/movi-player)** – Apache-2.0 license; provides FFmpeg/WebCodecs demuxing, audio decoding and playback engine.
- Nextcloud is a trademark of Nextcloud GmbH. This is an independent userscript and is not affiliated with Nextcloud.

## Disclaimer

This userscript is provided as-is, without warranty. Use it with your own Nextcloud instance and files at your own risk.
