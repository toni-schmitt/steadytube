# Compare FreeTube with and without SteadyTube

Compare how the same video plays in FreeTube with and without SteadyTube. **FreeTube** uses the app’s Local API. **SteadyTube** uses the same app with its Invidious API pointed at SteadyTube. The runner disables fallback in both profiles and checks where the player gets its media.

## Quick start

Use a graphical desktop with FreeTube, Bun, Node.js 22.18 or newer, and the [SteadyTube prerequisites](../README.md) installed. From the repository root, try the public Blender film *Big Buck Bunny*.

```sh
bun install --frozen-lockfile
bun run compare aqz-KE-bpKQ
```

The benchmark runs one muted FreeTube window at a time in the background. It keeps the window hidden and leaves playback timers running. Add `--show-window` to watch a trial. A graphical desktop is still required. A pair takes at least three minutes and 4K streaming can use several hundred MB. Other work can use the same network and GPU, which can affect the measurements.

Each window uses a new temporary profile with its own local history. The runner checks the profile path and settings before starting. The default executable is `/Applications/FreeTube.app/Contents/MacOS/FreeTube`. Supply `--app /path/to/executable` to test another build. The automation targets FreeTube 0.26.1's Electron app, settings and player UI.

By default, the runner starts a fresh SteadyTube from this checkout for each Invidious trial. It uses a temporary cache, a random loopback port, and disables signed-in fallback and the optional PO-token helper. The runner removes its test data after each trial. The trial makes real network requests to YouTube.

## Repeat a workload

```sh
bun run compare --rounds 2 --seconds 120 --quality 2160 --seek 300 --json aqz-KE-bpKQ > results.jsonl
```

- Supply one or more 11-character video IDs. Use `--` before an ID that starts with a dash. Choose regular on-demand videos longer than the playback window. Leave at least 10 seconds after the seek target.
- The first video starts with FreeTube's Local API. The order alternates across videos and reverses each round. Test several videos at different times of day before drawing a conclusion.
- The default is 90 seconds of advancing playback at a requested 2160p, then a seek to around halfway. After three seconds of playback there, the runner leaves the watch page and reopens the video without a timestamp. It checks that FreeTube resumes within two seconds of the saved position and plays for another three seconds.
- `--json` writes one JSON object per trial to standard output. Progress goes to standard error. Results contain the video IDs you provided. Keep them private if needed.
- To test your usual daemon, add `--instance http://127.0.0.1:8787`. This uses the daemon's existing cache, logs, network settings and any configured signed-in fallback. For a members-only video you have access to, use this mode and evaluate it separately from public video reliability. The fresh Local API profile remains signed out.

## Diagnose a playback stall

Use `--diagnostics` to capture player events and the isolated daemon's debug logs together on stderr. JSON results stay on stdout. For example, to check 4K playback for a minute, run

```sh
bun run compare --quality 2160 --seconds 60 --diagnostics --json aqz-KE-bpKQ 2>playback.log
```

If earlier stalls end the trial before the timestamp you want to inspect, add `--interruption-limit 120` to allow two minutes of accumulated delay per phase. This keeps the 60-second startup deadline. Use `--quality 4320` for 8K and check the actual height in the results.

In the disposable FreeTube profiles this records `waiting`, `playing`, media errors and rejected Media Source buffer appends. Each `[PLAYER]` line shows the playback position and, when available, buffered time ranges in seconds. A rejected append also includes the byte count and the exception name, even if the buffer has been detached. The diagnostic hook rethrows the original exception so the player handles it as usual. With `--instance`, check the existing daemon's own log for the server side.

Match a player error to the preceding `Playback body ended` by UTC time and byte count. For example, `QuotaExceededError` on an append means the player could not fit that data in its media buffer. Repeated attempts to append the same bytes can happen without another network request. A stall with an unfinished transfer calls for checking `maxGapMs`, `phase`, `partRange` and any recovery for that request instead. The trace can include viewing IDs and local paths.

## Read the results

| Field | Meaning |
| --- | --- |
| `hidden` | True when the background runner observed no window being shown or focused and verified the windows were hidden at the end. False for `--show-window`. |
| `startMs`, `seekMs`, `resumeMs` | Time from the action until two samples show advancing playback. Sampling is roughly every 100 ms. App launch time is excluded. |
| `height`, `fps` | Last observed video height and approximate frames per second during the initial window. Compare like qualities. FreeTube may select a lower resolution. |
| `playedSec`, `positionSec` | Seconds played and the last position before the deliberate seek. Replaying a section after a reload can make these differ. |
| `stalls`, `stallMs` | Gaps of at least one second without media progress and their total duration, across all three phases. Initial loading, deliberate seeking and resume latency are separate. |
| `sabrReloads`, `media403s` | FreeTube SABR reload notifications and HTTP 403 responses the player saw on media requests. SteadyTube may recover an upstream failure before it reaches the player. |
| `timeline` | The initial playback window in the JSON output. The clock starts when the video first advances and ends before the seek or when the test stops. |

Use `timeline.durationMs` for elapsed time, including stalls. Each entry in `timeline.stalls` gives the start (`atMs`) and length (`durationMs`) of a pause in milliseconds. The runner counts from the last observed progress through the last sample without progress. A pause still in progress at the end of the test may last longer.

Each entry in `timeline.reloads` gives the time FreeTube displayed a reload notice (`atMs`) and the last observed position in the video (`positionSec`). A single pause can include several reloads, and a pause can also happen without a reload.

A clean trial reports `ok`. An `interrupted` trial completed with stalls, SABR reloads or media 403s. Other statuses identify an incomplete trial. Each phase allows 60 seconds for playback to begin. After that, the runner stops the phase if elapsed time exceeds measured playback by `interruptionLimitSec` (45 seconds by default). This catches repeated reloads even if playback briefly resumes between them. The `start` phase includes the initial continuous playback window. Later phases that never ran have null timings.

The command exits nonzero if any trial was interrupted or incomplete. Look at interruptions and failures before comparing timings. A short run cannot establish week-long reliability.

## December 2026 results

On December 12, I compared FreeTube 0.26.1 and SteadyTube 2026.12.1 on one Mac and one connection. I used fresh profiles with fallback disabled. Each pair had the same resolution and frame rate. The first pair ran in visible windows and the other three ran in the background.

| Video | Quality | FreeTube stopped at | FreeTube reloads | SteadyTube |
| --- | --- | ---: | ---: | --- |
| [Big Buck Bunny](https://www.youtube.com/watch?v=aqz-KE-bpKQ) | 2160p · 60 fps | 59.6 s | 13 | Passed |
| [Costa Rica](https://www.youtube.com/watch?v=LXb3EKWsInQ) | 2160p · 60 fps | 52.7 s | 5 | Passed |
| [Vectors](https://www.youtube.com/watch?v=fNk_zzaMoSs) | 1080p · 30 fps | 50.1 s | 8 | Passed |
| [Sintel](https://www.youtube.com/watch?v=eRsGyueVLvQ) | 872p · 24 fps | 59.9 s | 20 | Passed |

The runner stopped each FreeTube trial after 45 seconds of accumulated delay. The table shows the last position in the video. Repeated reloads sometimes replayed the same section. SteadyTube completed 90 seconds of playback, a seek and a resume on all four videos without stalls or reloads. Neither setup returned a media HTTP 403 error to the player.

### Playback timeline

The original four tests counted reloads but could overestimate waiting time when a sample arrived late. For the [README timeline](../README.md#real-world-results-from-my-own-usage), I repeated *Big Buck Bunny* on December 12 with the corrected timer. Both runs used hidden windows at 2160p and 60 fps.

The clock shows elapsed time from the start of playback. The triangles mark reload notices. The orange intervals show how long playback stopped. FreeTube reloaded 10 times and spent 45 seconds waiting across nine pauses. The last pause included two reloads and lasted at least 9.6 seconds. When the test stopped after 1 minute and 46 seconds, FreeTube was 58 seconds into the video. SteadyTube reached 90 seconds without a pause.

```sh
bun run compare --json aqz-KE-bpKQ
```

### Repeat the four tests

To try the same videos with the current runner, use the [quick start](#quick-start) setup and run both commands.

```sh
bun run compare --show-window aqz-KE-bpKQ
bun run compare LXb3EKWsInQ fNk_zzaMoSs eRsGyueVLvQ
```

## Subscription refresh

```sh
bun run compare --channel UC_x5XG1OV2P6uZZ5FSM9Ttw
```

Repeat `--channel` for each public channel ID. The runner seeds only these subscriptions and opens FreeTube's Videos tab with RSS enabled. `refreshMs` measures time until the UI reports a refresh. `successful` counts distinct requested playlist feeds with successful HTTP responses. A missing feed is reported even if FreeTube subsequently uses another method to populate the tab. Use a representative channel set to measure a large subscription refresh.
