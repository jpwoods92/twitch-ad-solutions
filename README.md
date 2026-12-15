# Twitch Ad Solutions for uBlock Origin

A self-contained uBlock Origin (`userResourcesLocation`) scriptlet ([`twitch-videoad.js`](./twitch-videoad.js)) that removes Twitch Server-Side Ad Insertion (SSAI) video ads while preserving live stream playback.

## Browser Compatibility

- **Works with full uBlock Origin (Manifest V2)** on Firefox, LibreWolf, Brave, Edge/Chromium MV2 builds, or other browsers where full uBlock Origin and `userResourcesLocation` are supported.
- **Does NOT work with uBlock Origin Lite (Manifest V3)** on Chrome: uBO Lite does not support `userResourcesLocation` or arbitrary custom scriptlet injection. If you are on Chrome MV3 without full uBlock Origin, you would need a userscript manager (such as Violentmonkey or Tampermonkey) with a dedicated userscript instead.

## How It Works (Two-Tier Strategy)

Twitch stitches ads directly into the stream's HLS (`.m3u8`) media playlists inside a Web Worker (`amazon-ivs-wasmworker`), so network-blocking `.m3u8` URLs breaks the stream itself. `twitch-videoad.js` wraps `window.Worker` and `window.fetch` at `document_start` to intercept playlists in both the worker and main thread:

1. **Tier 1 — Anonymous Backup Stream Swap (Primary for Live Streams):**
   - When an ad break is detected on the main stream, the script requests an isolated, unauthenticated `PlaybackAccessToken_Template` from `gql.twitch.tv/gql` cycling through `backupProfiles` (`embed`, `popout`, `frontpage`, `autoplay`, `picture-in-picture`, `android:site`, `ios:site`, `mobile_web:site`, `thunderdome`) with a fresh random 32-character `X-Device-Id`, `credentials: 'omit'`, and stripped `acmb`/session query parameters.
   - It fetches the clean backup master playlist from `usher.ttvnw.net` (`fast_bread=false`, codec-locked to match the primary stream), selects the closest matching resolution/FPS/codec variant (with a 480p fallback if the matched backup variant still carries ads), resolves all relative segment URLs, and strips prefetch tags so segments are finalized.
   - Once the primary stream stays clean for `cleanPollsRequired` consecutive polls, it aligns the switch back with the primary playlist flip, runs a soft React `mediaPlayerInstance` A/V resync on backup entry/exit, and monitors for playback or video-only frame stalls on visible tabs.

2. **Tier 2 — M3U8 Ad-Segment & Tag Stripping (Fallback / `strip-only` / VODs):**
   - If no clean backup stream is available (or on VODs / `strip-only` mode), the script parses the media `.m3u8`, strips ad `#EXT-X-DATERANGE` markers, `#EXT-X-CUE-*`/`#EXT-X-SCTE35-OUT` tags, ad segments, and ad `#EXT-X-TWITCH-PREFETCH` lines, increments `#EXT-X-MEDIA-SEQUENCE` and `#EXT-X-DISCONTINUITY-SEQUENCE` when leading segments are stripped, inserts `#EXT-X-DISCONTINUITY` across mid-roll gaps, and restores any overwritten `#EXT-X-MAP` init segment.
   - When a live mid-roll strips down to zero remaining live segments, it holds the last non-empty live playlist snapshot so the player does not prematurely declare the channel offline.

## Setup in uBlock Origin

### 1. Host or Serve `twitch-videoad.js`

uBlock Origin fetches `userResourcesLocation` over HTTP(S) (or `file:///` in Chromium MV2):

- **GitHub Raw URL:**
  ```text
  https://raw.githubusercontent.com/jpwoods92/twitch-ad-solutions/main/twitch-videoad.js
  ```
  *(To test a newly pushed commit immediately—bypassing GitHub's ~5-minute `/main/` CDN cache and uBlock Origin's local asset cache—temporarily replace `main` with the specific commit SHA, click **Apply changes**, toggle uBO off/on, and switch back to `main` afterwards.)*
- **Local HTTP Server (recommended for local testing on Firefox):**
  ```bash
  python3 -m http.server 8765 --bind 127.0.0.1
  ```
  URL to use: `http://127.0.0.1:8765/twitch-videoad.js`
- **Local `file://` URL (Chromium MV2 only; Firefox blocks `file://` fetches from extensions):**
  `file:///mnt/Games3/Code_Projects/twitch-ad-solutions/twitch-videoad.js`

> **Important:** `/// twitch-videoad.js` must remain on line 1 with LF line endings, no other lines starting with `///`, and **no blank lines** inside the scriptlet body (uBlock Origin's resource parser uses blank lines to delimit resources).

### 2. Configure uBlock Origin

1. Open the **uBlock Origin Dashboard**.
2. Go to the **My filters** tab and paste the contents of [`filters.txt`](./filters.txt) (at minimum `twitch.tv##+js(twitch-videoad)`), then click **Apply changes**.
3. Go to the **Settings** tab and check **I am an advanced user**.
4. Click the **gear icon** next to *I am an advanced user* to open **Advanced settings**.
5. Find `userResourcesLocation` (default `unset`) and set it to your script URL:
   ```text
   userResourcesLocation http://127.0.0.1:8765/twitch-videoad.js
   ```
   *(If you already have a URL in `userResourcesLocation`, separate multiple URLs with a single space.)*
6. Click **Apply changes**.
7. **Disable and re-enable uBlock Origin** (or restart your browser) so uBO fetches and compiles the custom scriptlet, then reload Twitch.

## Configuration & Filter Arguments

You can pass optional arguments directly in **My filters**:

- `twitch.tv##+js(twitch-videoad, debug)` — Enable `[twitch-videoad]` console diagnostics.
- `twitch.tv##+js(twitch-videoad, nobanner)` — Hide the subtle in-player status pill (`Ad blocked (embed · 1080p60)`).
- `twitch.tv##+js(twitch-videoad, strip-only)` — Skip Tier 1 backup requests and use M3U8 ad stripping only.
- `twitch.tv##+js(twitch-videoad, nosync)` — Disable the automatic soft pause/play A/V resync on backup stream entry and exit.

You can also adjust defaults in the `CONFIG` object near the top of `twitch-videoad.js` (e.g., `backupProfiles`, `allowCodecMismatchFallback`, `syncPlayerOnSwap`, `recoverStalledVideo`, `skipReloadOnHevc`).

## Privacy & Security

- Backup GQL and Usher requests always use `credentials: 'omit'` and **never** read, store, or forward your `Authorization`, `Cookie`, `Device-ID`, `X-Device-Id`, or `Client-Session-Id` values.
- Only `Client-ID`, `Client-Version`, and (optionally on HTTP 400/403 retry) `Client-Integrity` are held in memory for `https://gql.twitch.tv/gql`; each backup token request generates a fresh random 32-character `X-Device-Id`.
- Status banners use `document.createElement` and `textContent` (no `innerHTML`).

## Diagnostics

To inspect what the scriptlet is doing in the Twitch tab console (to verify the loaded build `version`, worker hooking, active backup profile, or recent status transitions):

```js
console.log(JSON.stringify(window.__twitchAdStripDebug, null, 2));
```

`window.__twitchAdStripDebug` exposes non-secret metadata only (`version`, worker counters, channel/status state, `playerSyncCount`, `lastSyncAction`, `lastBackupAttempts`, and the last 30 events)—no tokens, signatures, cookies, or integrity headers are recorded.

## Realistic Expectations & Caveats

- **Resolution drops during ads:** Some Twitch `playerType` backups (such as `embed` or `popout`) are occasionally capped by Twitch (e.g., 720p or 480p) during ad breaks. Playback automatically returns to your chosen quality when the ad ends.
- **Simultaneous ad breaks:** If Twitch injects ads into every `backupProfiles` context at the same time, Tier 2 M3U8 stripping activates; on 100% pre-roll ads with no live segments yet, the player will pause briefly until live segments begin.
- **Upstream Twitch changes:** Twitch periodically changes `playerType` behavior or GQL requirements, so `backupProfiles` order may need tuning over time.

## Verification

```bash
node --check twitch-videoad.js
node --test test/twitch-videoad.test.mjs
```
