# SteadyTube

**Make stock FreeTube just work.**

SteadyTube is a tiny background helper on your computer that keeps **FreeTube** playing YouTube videos smoothly — without SABR buffering loops, flaky public Invidious servers, switching to a web browser, or IPv6 bot blocks.

- **Silent fallback** — if a video ever hits a bot-check, age gate, or mid-video `403`, SteadyTube tries to recover automatically in the background without popping up errors
- **Watch members-only videos in FreeTube** — support creators with YouTube channel memberships? Enable the optional signed-in Tier 2 profile to play your members-only videos directly in FreeTube while keeping all browsing cookie-free and starting fresh public-video lookups anonymously
- **Works with stock FreeTube** — no fork, no browser extension, SponsorBlock stays intact
- **100% local & privacy-first** — browsing, search, channels, comments, and RSS subscriptions go straight from your machine to YouTube with no third-party Invidious server and no cookies
- **Pinned to IPv4** — avoids residential IPv6 *"YouTube has blocked your IP"* bans automatically

---

## Real-World Results from my own usage

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/usage-stats-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/usage-stats-light.svg" />
  <img alt="SteadyTube Real-World Usage Stats (Nov 21 – Dec 5, 2026): 176 of 177 playback attempts had no logged failure (99.4%), 76 recoveries across 77 logged server retries (98.7%, including 17 of 17 after v0.2.0), typical video resolve ~1.0 s, 39,678 chunk requests with 0 logged HTTP 5xx responses, and logged upstream stalls dropped from 58 before v0.2.0 to 0 across 13,903 chunk requests after the Nov 28 release." src="docs/usage-stats-light.svg" />
</picture>

> **Note:** These results come from my own local logs. SteadyTube **never sends any telemetry anywhere**.

## How It Works

```mermaid
flowchart LR
    FT["FreeTube<br/>(stock app)"] <-->|"http://127.0.0.1:8787<br/>(Invidious API)"| ST["SteadyTube<br/>(runs quietly in background)"]
    ST <-->|"IPv4 only<br/>(cookie-free browsing;<br/>optional Tier 2 for playback)"| YT["YouTube<br/>Video • Search • Channels • RSS"]

    style FT fill:#c92a35,color:#fff,stroke:none
    style ST fill:#1f7a73,color:#fff,stroke:none
    style YT fill:#264653,color:#fff,stroke:none
```

### Automatic Playback Recovery

SteadyTube starts fresh lookups **anonymously** (replays may reuse a cached stream) and retries anonymously when applicable before escalating. It only steps down the ladder if a stream fails, stalls, or returns incomplete formats *(direct members-only detection and clean `403` responses are on `main` and coming in the next Homebrew release)*:

```mermaid
flowchart TD
    Play(["You click a video in FreeTube"]) --> T1["Tier 1 — Fast Anonymous IPv4<br/>Direct streams &amp; anonymous refresh when applicable, zero cookies"]
    T1 -->|"Works (default)"| Watch(["Plays smoothly in FreeTube"])
    T1 -->|"Non-timeout, non-unavailable failure<br/>(members-only, age gate, bot check, 403,<br/>incomplete formats, etc. — if Tier 2 enabled)"| T2["Tier 2 — <b>Optional</b> Signed-In Fallback<br/>Isolated Firefox profile, never marks watched"]
    T1 -->|"Timeout, or Tier 2 off (not unavailable/members-only)<br/>(if Tier 3 enabled)"| T3["Tier 3 — Local Temporary Buffer<br/>Downloads to cache, streams locally, auto-cleans"]
    T1 -->|"Members-only (Tier 2 off), or auth-required (buffer off)"| Denied(["Stops cleanly (403)"])
    T1 -->|"Unavailable, or non-403 failure (buffer off)"| Failed(["Returns error"])
    T2 -->|"Works"| Watch
    T2 -->|"Members-only or auth-required"| Denied
    T2 -->|"Incomplete/HLS-only, or other non-403<br/>non-paywall error/timeout (if Tier 3 enabled)"| T3
    T2 -->|"Unavailable, other non-403 error/timeout<br/>on known paywall, or non-403 (buffer off)"| Failed
    T3 -->|"Works"| Watch
    T3 -->|"Download fails / times out"| Failed

    style T1 fill:#1f7a73,color:#fff,stroke:none
    style T2 fill:#e9c46a,color:#1d1d1d,stroke:#8a6a14,stroke-width:2px,stroke-dasharray:5 5
    style T3 fill:#f4a261,color:#1d1d1d,stroke:none
    style Denied fill:#57606a,color:#fff,stroke:none
    style Failed fill:#57606a,color:#fff,stroke:none
```

---

## Quick Start (3 Steps)

### 1. Install with Homebrew

```sh
brew install toni-schmitt/tap/steadytube
```

### 2. Start in the background

```sh
brew services start steadytube
```

SteadyTube now starts automatically when you log in and listens locally at `http://127.0.0.1:8787`.

### 3. Point FreeTube at SteadyTube

Open **FreeTube → Settings**:

| Setting | Location | Value |
| --- | --- | --- |
| **Revert to non-preferred backend on failure** | General | **ON** |
| **Preferred API Backend** | General | `Invidious API` |
| **Current Invidious Instance** | General | `http://127.0.0.1:8787` |
| **Set current instance as default** | General | Press the button once |
| **Default media format** | Player | `DASH formats` |
| **Fetch Feeds from RSS** | Subscription | **ON** |

That's it — refresh your subscriptions and play any video!

> **Note:** SteadyTube is designed for normal YouTube videos (VODs), channels, search, comments, and RSS subscriptions. Please feel free to open an issue if you wish to see support for livestreams, Trending/Popular feeds, or Windows. *(DRM-protected YouTube Movies & Shows are not supported.)*

---

## Optional & Advanced Setup

<details>
<summary><strong>Optional: Signed-in fallback for members-only, age-gated, or bot-checked videos (Tier 2)</strong></summary>

Tier 2 is **off by default** — all browsing is always cookie-free, and fresh video lookups start anonymously on Tier 1 (replays may reuse a cached stream). Enabling Tier 2 lets SteadyTube:

- **Play members-only & paywalled videos inside FreeTube** — if you support creators with YouTube channel memberships, SteadyTube detects members-only videos immediately and escalates straight to your signed-in Tier 2 profile, returning a clean `403` without unnecessary buffering if that account doesn't have membership access *(direct detection and clean `403` handling are on `main` and coming in the next Homebrew release)*.
- **Silently recover** from age-restricted videos, sudden IP bot-checks, or eligible playback failures on public videos without touching your everyday browser.

**Why a separate Firefox profile?**
- YouTube invalidates cookies when you browse interactively in the same profile. A dedicated profile that you only open once to sign in stays valid for months.
- Firefox stores cookies without macOS Keychain popups, so background playback works silently.

**Setup (~2 minutes):**

1. Create an isolated profile:
   ```sh
   /Applications/Firefox.app/Contents/MacOS/firefox -CreateProfile "yt-fallback"
   ```
2. Open **only** that profile and sign into your YouTube account (either a side-account, or the account that holds your channel memberships):
   ```sh
   /Applications/Firefox.app/Contents/MacOS/firefox -P "yt-fallback" --no-remote
   ```
3. *(Recommended)* Visit [myactivity.google.com/product/youtube](https://myactivity.google.com/product/youtube) in that window and turn **YouTube History → OFF**. *(SteadyTube also always passes `--no-mark-watched`.)*
4. Quit that Firefox window and don't use it for daily browsing.
5. Enable it in `~/.config/steadytube/config.json` *(SteadyTube automatically resolves logical profile names like `"yt-fallback"` via Firefox's `profiles.ini`, or you can paste the full profile directory path from `about:profiles`)*:
   ```json
   {
     "playback": {
       "authFallback": {
         "enabled": true,
         "cookiesFromBrowser": "firefox",
         "firefoxProfile": "yt-fallback"
       }
     }
   }
   ```
6. Restart SteadyTube:
   ```sh
   brew services restart steadytube
   ```

</details>

<details>
<summary><strong>Optional: PO-token helper (bgutil-ytdlp-pot-provider)</strong></summary>

If you install the [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) `yt-dlp` plugin and run its local HTTP server on `http://127.0.0.1:4416`, SteadyTube automatically detects the server and passes its address to `yt-dlp`. If the server isn't running, SteadyTube skips it after a short local check.

</details>

<details>
<summary><strong>Config file, logs, and uninstalling</strong></summary>

| Purpose | Path (macOS) |
| --- | --- |
| Config file (optional) | `~/.config/steadytube/config.json` |
| Temporary video cache (auto-cleaned) & remembered RSS feed list (`rss-families.json`) | `~/Library/Caches/steadytube/` |
| Logs | `~/Library/Logs/steadytube/daemon.log` |

**Check status:**
```sh
curl -s http://127.0.0.1:8787/api/v1/stats
```

**View live logs:**
```sh
tail -f ~/Library/Logs/steadytube/daemon.log
```

**Uninstall:**
```sh
brew services stop steadytube
brew uninstall steadytube
```

<details>
<summary>Common <code>config.json</code> options (with defaults)</summary>

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "allowRemoteBind": false,
  "logLevel": "info",
  "playback": {
    "videoCacheTtlSec": 1800,
    "ytDlpTimeoutMs": 25000,
    "streamStallTimeoutMs": 15000,
    "enableBgutilPot": true,
    "bgutilPotUrl": "http://127.0.0.1:4416",
    "authFallback": {
      "enabled": false,
      "cookiesFromBrowser": "firefox",
      "firefoxProfile": ""
    },
    "ephemeralBuffer": {
      "enabled": true,
      "maxCacheBytes": 2147483648,
      "ttlSeconds": 3600,
      "maxFormatHeight": 1080
    }
  },
  "rss": {
    "cacheTtlSec": 300,
    "maxConcurrentUpstream": 32
  },
  "thumbnails": {
    "cacheTtlSec": 1800,
    "maxEntries": 1000
  }
}
```

</details>

</details>

<details>
<summary><strong>Run from source (without Homebrew)</strong></summary>

Requires [Bun](https://bun.sh), `yt-dlp`, `deno`, and `ffmpeg`:

```sh
git clone https://github.com/toni-schmitt/steadytube.git
cd steadytube
bun install

# Run in the foreground:
bun run start

# Or install as a macOS Login Item (LaunchAgent):
./scripts/install-launchagent.sh
# Remove later with:
./scripts/uninstall-launchagent.sh
```

Run checks:
```sh
bun run typecheck
bun test
```

</details>

---

## License

MIT — see [LICENSE](LICENSE).

## AI Honesty

This project was completely generated by LLMs.

<a href="https://www.aihonestybadge.com" target="_blank" rel="noopener"><img src="https://www.aihonestybadge.com/badges/ai-generated.svg" alt="AI Generated Badge" style="max-width: 190px; height: auto;" /></a>
