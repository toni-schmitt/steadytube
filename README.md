# SteadyTube

**Make stock FreeTube just work.**

SteadyTube is a tiny background helper on your computer that keeps **FreeTube** playing YouTube videos smoothly — without SABR buffering loops, flaky public Invidious servers, switching to a web browser, or IPv6 bot blocks.

- **Silent fallback** — if a video ever hits a bot-check, age gate, or mid-video `403`, SteadyTube recovers in the background without popping up errors
- **Watch members-only videos in FreeTube** — support creators with YouTube channel memberships? Enable the optional signed-in Tier 2 profile to play your members-only videos directly in FreeTube while keeping all normal browsing and public videos 100% anonymous
- **Works with stock FreeTube** — no fork, no browser extension, SponsorBlock stays intact
- **100% local & privacy-first** — browsing, search, channels, comments, and RSS subscriptions go straight from your machine to YouTube with no third-party Invidious server and no cookies
- **Pinned to IPv4** — avoids residential IPv6 *"YouTube has blocked your IP"* bans automatically

---

## Real-World Results from my own usage

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/usage-stats-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/usage-stats-light.svg" />
  <img alt="From Nov 21 to Dec 11, 2026, 206 of 207 playback attempts succeeded (99.5%). SteadyTube silently recovered from 80 of 81 drops (98.8%). Typical stream setup took about one second. Since v0.2.0 on Nov 28, SteadyTube recovered from all 21 drops and logged no stream stalls across 19,440 chunks, down from 58 stalls before." src="docs/usage-stats-light.svg" />
</picture>

> These figures come from my own local logs. SteadyTube **never sends usage statistics anywhere**.

<details>
<summary><strong>Is SteadyTube still needed after the 0.26.1 fix?</strong></summary>

**On my connection, yes.** Across four videos on December 12, 2026, FreeTube reloaded 46 times. SteadyTube played 90 seconds of each video without a stall or reload.

I replayed *Big Buck Bunny* to time each pause from the start of playback.

<picture>
  <source media="(max-width: 620px)" srcset="docs/playback-comparison-compact.svg" />
  <img alt="In a separate 4K test of Big Buck Bunny, FreeTube reloaded at 0:35, 0:47, 1:00, 1:08, 1:14, 1:20, 1:25, 1:29, 1:36 and 1:41. It spent 45 seconds waiting. SteadyTube played for 90 seconds without a reload or a stall." src="docs/playback-comparison.svg" />
</picture>

After 1 minute and 46 seconds, FreeTube was 58 seconds into the video and still waiting for playback to resume.

[See the results for each video](docs/compare-freetube.md#december-2026-results) · [Try it on your connection](docs/compare-freetube.md#quick-start)

</details>

## How It Works

```mermaid
flowchart LR
    FT["FreeTube<br/>(stock app)"] <-->|"http://127.0.0.1:8787<br/>(Invidious API)"| ST["SteadyTube<br/>(runs quietly in background)"]
    ST <-->|"IPv4 only<br/>(anonymous)"| YT["YouTube<br/>Video • Search • Channels • RSS"]

    style FT fill:#e63946,color:#fff,stroke:none
    style ST fill:#2a9d8f,color:#fff,stroke:none
    style YT fill:#264653,color:#fff,stroke:none
```

### Automatic Playback Recovery

SteadyTube always tries **anonymous playback first**. It only steps down the ladder if YouTube blocks or throttles a stream:

```mermaid
flowchart TD
    Play(["You click a video in FreeTube"]) --> T1["Tier 1 — Fast Anonymous IPv4<br/>Direct 1080p / 4K streams, zero cookies"]
    T1 -->|"Works (default)"| Watch(["Plays smoothly in FreeTube"])
    T1 -->|"Members-only, bot check, age gate, or 403"| T2["Tier 2 — <b>Optional</b> Signed-In Fallback<br/>Isolated Firefox profile, never marks watched"]
    T2 -->|"Works"| Watch
    T2 -->|"Still blocked or throttled"| T3["Tier 3 — Local Temporary Buffer<br/>Downloads to cache, streams locally, auto-cleans"]
    T3 --> Watch

    style T1 fill:#2a9d8f,color:#fff,stroke:none
    style T2 fill:#e9c46a,color:#1d1d1d,stroke:#8a6a14,stroke-width:2px,stroke-dasharray:5 5
    style T3 fill:#f4a261,color:#1d1d1d,stroke:none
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

Requires FreeTube 0.21 or newer (older builds loaded the renderer from `file://` and sent `Origin: null`, which SteadyTube refuses).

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

Tier 2 is **off by default** — all browsing and normal public videos stay completely anonymous on Tier 1. Enabling Tier 2 lets SteadyTube:

- **Play members-only & paywalled videos inside FreeTube** — if you support creators with YouTube channel memberships, SteadyTube detects members-only videos immediately and escalates straight to your signed-in Tier 2 profile (returning a clean `403` without unnecessary buffering if that account doesn't have membership access).
- **Silently recover** from age-restricted videos, sudden IP bot-checks, or playback errors without touching your everyday browser.

**Why a separate Firefox profile?**
- YouTube invalidates cookies when you browse interactively in the same profile. A dedicated profile that you only open once to sign in stays valid for months.
- Firefox stores cookies without macOS Keychain popups, so background playback works silently.

**Setup (~2 minutes):**

```sh
steadytube setup
```

Pick Firefox or a browser based on it, such as LibreWolf or Zen. If you have none, `setup` downloads Firefox and deletes it again afterwards. Sign in with a side-account or with the account that holds your channel memberships. SteadyTube then saves the login in its own browser profile and restarts.

SteadyTube checks the login whenever it starts, by requesting one public video with it. If YouTube has signed you out or the login can't be read, a window tells you, and its **Fix now** button opens the setup again. On Linux you get a desktop notification instead.

- *(Recommended)* While the browser is open for the sign-in, visit [myactivity.google.com/product/youtube](https://myactivity.google.com/product/youtube) and turn **YouTube History → OFF**. *(SteadyTube also always passes `--no-mark-watched`.)*
- Chrome, Brave and Edge don't work here because they encrypt their cookies. On macOS, the key for that also unlocks your everyday profile. Safari can't open a profile from another folder.
- To use a profile you already have, open `~/.config/steadytube/config.json`, set `playback.authFallback.enabled` to `true` and `playback.authFallback.firefoxProfile` to the full path of its folder. On macOS, that folder can't be in `~/Library/Application Support`, because macOS keeps background services out of other apps' folders there. A plain profile name such as `"yt-fallback"` fails for the same reason.

</details>

<details>
<summary><strong>Optional: PO-token helper (bgutil-ytdlp-pot-provider)</strong></summary>

If you install the [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) `yt-dlp` plugin and run its local HTTP server on `http://127.0.0.1:4416`, SteadyTube automatically detects the server and passes its address to `yt-dlp`. If the server isn't running, SteadyTube skips it with zero delay.

</details>

<details>
<summary><strong>Config file, logs, and uninstalling</strong></summary>

| Purpose | Path (macOS) |
| --- | --- |
| Config file (optional) | `~/.config/steadytube/config.json` |
| Temporary video cache (auto-cleaned) & remembered RSS feed list (`rss-families.json`) | `~/Library/Caches/steadytube/` |
| Logs | `~/Library/Logs/steadytube/daemon.log` |
| Browser profile with your YouTube sign-in (only after `steadytube setup`) | `~/.local/share/steadytube/profiles/` |

**Check status:**
```sh
curl -s http://127.0.0.1:8787/api/v1/stats
```

**View live logs:**
```sh
tail -F ~/Library/Logs/steadytube/daemon.log
```

The default `info` level includes playback recoveries, cancellations, paced segments, and requests taking at least five seconds. For a full trace, set `"logLevel": "debug"` in the config file, restart SteadyTube and reproduce the problem. Record the local time, the video timestamp and the quality selected in FreeTube. Log timestamps use UTC. Check `daemon.log.1` too if the log rotated at 10 MiB.

Follow a playback `requestId` within one daemon run. `Playback request pending` is a five-second progress report. `Playback response` covers requests such as rejected ranges and HEAD. For a streamed response, read `Playback body ended` and compare `bytesSent` with `expectedBytes`. A `206` describes the response headers. A `complete` body means the HTTP server pulled the stream to the end. Only the player can confirm that it accepted and decoded those bytes.

`headersMs` and `firstByteMs` start at request arrival. `maxGapMs` measures the longest pause from headers through the last body read, including client backpressure. `recoveryMs` and `paceWaitMs` are already included in `elapsedMs`. `windowBytes` counts the pacer's recent requested ranges. FreeTube tracks its buffer occupancy separately. An `aborted` body can be a seek or a quality change.

For a spinner after complete transfers, [compare playback with player diagnostics](docs/compare-freetube.md#diagnose-a-playback-stall). Logs can reveal video and channel IDs and local paths. Review excerpts before sharing them and return to `info` when done.

**Uninstall:**
```sh
brew services stop steadytube
brew uninstall steadytube
```

If you ran `steadytube setup`, also delete `~/.local/share/steadytube`. It contains your YouTube sign-in.

<details>
<summary>All available <code>config.json</code> options (with defaults)</summary>

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "allowRemoteBind": false,
  "logLevel": "info",
  "cacheDir": "~/Library/Caches/steadytube",
  "logDir": "~/Library/Logs/steadytube",
  "binaries": {
    "ytDlp": "yt-dlp",
    "deno": "deno",
    "ffmpeg": "ffmpeg"
  },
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
    "negativeCacheTtlSec": 60,
    "maxConcurrentUpstream": 32
  },
  "thumbnails": {
    "cacheTtlSec": 1800,
    "maxEntries": 1000,
    "maxEntryBytes": 2097152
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

To compare FreeTube and SteadyTube on the same videos, run
`bun run compare --help`. The [playback comparison guide](docs/compare-freetube.md)
explains the temporary profiles, timings, and optional RSS check.

</details>

---

## License

MIT — see [LICENSE](LICENSE).

## AI Honesty

This project was completely generated by LLMs.

<a href="https://www.aihonestybadge.com" target="_blank" rel="noopener"><img src="https://www.aihonestybadge.com/badges/ai-generated.svg" alt="AI Generated Badge" style="max-width: 190px; height: auto;" /></a>
