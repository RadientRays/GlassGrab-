<div align="center">
  <img src="assets/banner.png" alt="GlassGrab — Dark Liquid Glass Video Downloader" width="100%" />

  <br /><br />

  <h1>GlassGrab</h1>
  <p>
    <b>A Dark Liquid Glass IDM-style floating video downloader for Brave, Chrome &amp; Edge on Windows.</b><br />
    Click-to-open compact glass orb • Auto-fades out of your way • Works with Free Download Manager, built-in HLS, and <code>yt-dlp</code> + <code>FFmpeg</code>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Manifest-V3-22c55e?style=flat-square" alt="Manifest V3" />
    <img src="https://img.shields.io/badge/Browsers-Brave%20%7C%20Chrome%20%7C%20Edge-38bdf8?style=flat-square" alt="Brave Chrome Edge" />
    <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-6366f1?style=flat-square" alt="Windows" />
    <img src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" alt="MIT License" />
  </p>
</div>

---

## Highlights

- **Dark Liquid Glass Floating Icon** — Sits unobtrusively on the top-right corner of any HTML5 video player as a compact smoked-glass orb, **fades to 22% opacity after 5 seconds** so it never blocks video content, and **fluidly expands when clicked** into a full quality picker.
- **3 Switchable Themes** — **Dark Liquid Glass** (default), **Modern Dark**, and **Classic IDM (Silver-Blue)** — all Shadow DOM isolated so websites can never break the UI, and automatically hidden in fullscreen.
- **Free Download Manager (FDM) Integration** — Direct video streams (`MP4`, `WebM`, `MKV`, `MOV`, `M4A`, etc.) trigger standard Chromium downloads with preserved `Referer`/`Origin` headers so your official FDM browser extension catches them automatically, plus a quick **`FDM`** button and 1-click **`Copy URL`** on every stream.
- **Built-in Multi-Connection HLS (`.m3u8`) Engine** — Automatically parses master playlists into selectable resolutions (`1080p HD`, `720p HD`, `480p`, etc.) and downloads fMP4 / MPEG-TS / AES-128 streams with 6 concurrent connections right in the browser — zero external tools required.
- **Optional 1-Click Windows Companion Helper** — Pure PowerShell (no admin required) that auto-detects your installed **`yt-dlp`**, **FDM's bundled `ffmpeg.exe`** (or PATH `ffmpeg`), and **Node.js / Deno**, unlocking multi-quality downloads (`4K`, `1440p`, `1080p60`, `720p`, `480p`, `360p`, **`MP3 Audio`**) across YouTube, TikTok, Instagram, Twitter/X, Reddit, Twitch, Vimeo, and 1,000+ sites with live progress and a **`Show file`** button.

---

## Quick Install (Brave / Chrome / Edge)

1. Download or clone this repository:
   ```bash
   git clone https://github.com/RadientRays/GlassGrab.git
   ```
2. Open **`brave://extensions`** (or `chrome://extensions` / `edge://extensions`).
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the **`GlassGrab`** folder.
5. Open any video website — click the glowing green Dark Liquid Glass icon at the top-right of the video to download!

---

## Optional: Enable YouTube & 1,000+ Sites (4K / 1080p / MP3)

Modern YouTube uses adaptive split video+audio streams and client verification that pure-browser extensions cannot merge alone. GlassGrab includes a lightweight, transparent PowerShell Native Messaging helper:

1. Make sure [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) is installed (plus `ffmpeg` — note that **GlassGrab automatically detects `ffmpeg.exe` bundled inside Free Download Manager** if you already have FDM installed!):
   ```cmd
   winget install yt-dlp.yt-dlp
   ```
   *(Optional if you don't have FDM or FFmpeg: `winget install Gyan.FFmpeg`)*
2. Double-click **`native-host\install-helper.bat`** — it automatically finds your GlassGrab Extension ID in Brave/Chrome/Edge and registers user-level `HKCU` keys (no Administrator prompt needed).
3. Click **Reload (↻)** on GlassGrab in `brave://extensions` and refresh YouTube.

To remove the helper anytime, double-click **`native-host\uninstall-helper.bat`**.

---

## Architecture

```text
GlassGrab/
├── manifest.json                 # Chrome/Brave Manifest V3 definition
├── icons/                        # Multi-resolution Dark Liquid Glass PNG icons (16–128px)
├── assets/                       # README banner & master artwork
├── background/
│   ├── parsers.js                # Media classifier, HLS M3U8 & DASH MPD parsers, filename sanitizer
│   └── service-worker.js         # Passive webRequest sniffer, DNR headers, FDM/HLS/Helper router
├── content/
│   ├── page-hook.js              # Lightweight MAIN-world video metadata observer
│   ├── hls-downloader.js         # 6-connection in-browser HLS downloader (fMP4 + AES-128)
│   └── overlay.js                # Shadow DOM Dark Liquid Glass collapsing icon & quality menu
├── popup/                        # Dark Liquid Glass toolbar popup & settings UI
├── native-host/                  # Optional pure-PowerShell Windows Native Messaging helper
│   ├── host.ps1                  # Multi-client yt-dlp + FFmpeg + FDM companion host
│   ├── host.cmd                  # Native Messaging stdio launcher
│   ├── install-helper.bat/.ps1   # Auto-detecting 1-click HKCU installer
│   └── uninstall-helper.bat      # Clean 1-click uninstaller
└── test/
    └── test-parsers.mjs          # Unit + native messaging binary framing test suite
```

---

## Privacy & Security

- **100% Local** — Zero analytics, zero remote telemetry, zero third-party API servers.
- **Scoped Local Cookie Use** — If a YouTube download requires authenticated session fallback, cookies are passed strictly over local stdio to `native-host\host.ps1`, written to a temporary file for that single `yt-dlp` run, and immediately deleted in a `finally` block.
- **Run Tests Locally**:
  ```bash
  node test/test-parsers.mjs
  ```

---

## License

Released under the [MIT License](LICENSE).
