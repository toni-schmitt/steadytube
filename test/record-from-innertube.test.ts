import { describe, expect, jest, test } from "bun:test";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { noopLogger } from "../src/logger.ts";
import { tryFastInnertubeDirect } from "../src/media/record-from-innertube.ts";
import { makeEmptyHints } from "./helpers/innertube-hints.ts";

const VIDEO_ID = "abc123XYZ99";
const NOW_SEC = Math.floor(Date.now() / 1000);
// Both lie before the builder's own six-hour default expiry.
const ADAPTIVE_EXPIRE_SEC = NOW_SEC + 5 * 3600;
const MUXED_EXPIRE_SEC = NOW_SEC + 3600;

function googlevideoUrl(itag: number, expireSec: number, tag = ""): string {
  return `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}&expire=${expireSec}&clen=1000&dur=10.000${tag}`;
}

function adaptiveFormat(itag: number, mimeType: string, extra: Record<string, unknown> = {}) {
  return {
    itag,
    url: googlevideoUrl(itag, ADAPTIVE_EXPIRE_SEC),
    mime_type: mimeType,
    init_range: { start: 0, end: 99 },
    index_range: { start: 100, end: 199 },
    content_length: 1000,
    bitrate: 128_000,
    ...extra,
  };
}

const serveAnyRange = async () => new Response("x", { status: 206 });

// An InnerTube client whose every getBasicInfo call answers with the given streaming data.
function makeDeps(streamingData: Record<string, unknown>, infoExtra: Record<string, unknown> = {}) {
  const info = {
    playability_status: { status: "OK" },
    basic_info: { duration: 10, title: "Test video" },
    streaming_data: streamingData,
    ...infoExtra,
  };
  return {
    innertubeProvider: {
      getClient: async () => ({ getBasicInfo: async () => info }),
    } as unknown as AnonymousInnertubeProvider,
    fetchRaw: serveAnyRange,
    logger: noopLogger,
    nextRecordGen: () => 1,
  };
}

const VIDEO_137 = adaptiveFormat(137, 'video/mp4; codecs="avc1.640028"', { width: 1920, height: 1080 });
const AUDIO_140 = adaptiveFormat(140, 'audio/mp4; codecs="mp4a.40.2"');
const MUXED_18 = {
  itag: 18,
  url: googlevideoUrl(18, MUXED_EXPIRE_SEC),
  mime_type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
  width: 640,
  height: 360,
};

describe("tryFastInnertubeDirect", () => {
  test.each([
    ["UC1234567890123456789012", true],
    ["UC2222222222222222222222", false],
  ])("applies the watch owner's verification only to the matching player channel %s", async (channelId, verified) => {
    const authorId = "UC1234567890123456789012";
    const hints = makeEmptyHints({ authorId, verifiedAuthorId: authorId });
    const deps = makeDeps({ adaptive_formats: [VIDEO_137, AUDIO_140] }, { basic_info: { channel_id: channelId } });

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(hints), deps);

    expect(record!.payload).toMatchObject({ authorId: channelId, authorVerified: verified });
  });

  test("registers the muxed streams and lowers the record expiry to their URL expiry", async () => {
    const deps = makeDeps({ adaptive_formats: [VIDEO_137, AUDIO_140], formats: [MUXED_18] });

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(record).not.toBeNull();
    expect(record!.expiresAt).toBe(MUXED_EXPIRE_SEC * 1000);
    const muxed = record!.targetsByFid.get("18");
    expect(muxed).toMatchObject({ kind: "remote", itag: 18, url: MUXED_18.url, mimeType: "video/mp4" });
  });

  // An InnerTube client that answers each getBasicInfo call with answers[client] and records the
  // clients it was asked for.
  function makeClientDeps(answers: Record<string, () => unknown>) {
    const clients: string[] = [];
    const deps = {
      innertubeProvider: {
        getClient: async () => ({
          getBasicInfo: async (_videoId: string, opts: { client: string }) => {
            clients.push(opts.client);
            return answers[opts.client]!();
          },
        }),
      } as unknown as AnonymousInnertubeProvider,
      fetchRaw: serveAnyRange,
      logger: noopLogger,
      nextRecordGen: () => 1,
    };
    return { deps, clients };
  }

  // A usable answer whose video URL names the client that gave it.
  const usableAnswer = (client: string) => () => ({
    playability_status: { status: "OK" },
    basic_info: { duration: 10 },
    streaming_data: { adaptive_formats: [{ ...VIDEO_137, url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC, `&c=${client}`) }, AUDIO_140] },
  });

  test.each([
    // Usable formats, so only the status rules this answer out.
    ["answers a status other than OK", () => ({
      playability_status: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" },
      streaming_data: { adaptive_formats: [VIDEO_137, AUDIO_140] },
    })],
    ["throws", () => {
      throw new Error("Player request failed");
    }],
    ["lists no audio format", () => ({ playability_status: { status: "OK" }, streaming_data: { adaptive_formats: [VIDEO_137] } })],
  ])("tries VISIONOS, ANDROID_VR and IOS in that order while a client %s", async (_name, failingAnswer) => {
    const { deps, clients } = makeClientDeps({ VISIONOS: failingAnswer, ANDROID_VR: failingAnswer, IOS: usableAnswer("IOS") });

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(clients).toEqual(["VISIONOS", "ANDROID_VR", "IOS"]);
    expect(record!.targetsByFid.get("137")).toMatchObject({ url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC, "&c=IOS") });
  });

  const loginRequired = () => ({ playability_status: { status: "LOGIN_REQUIRED" } });

  test.each([
    ["VISIONOS", { VISIONOS: usableAnswer("VISIONOS"), ANDROID_VR: usableAnswer("ANDROID_VR"), IOS: usableAnswer("IOS") }, ["VISIONOS"]],
    ["ANDROID_VR", { VISIONOS: loginRequired, ANDROID_VR: usableAnswer("ANDROID_VR"), IOS: usableAnswer("IOS") }, ["VISIONOS", "ANDROID_VR"]],
  ])("builds the record from %s, the first client with a usable answer, and asks no later client", async (firstUsable, answers, asked) => {
    const { deps, clients } = makeClientDeps(answers);

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(clients).toEqual(asked);
    expect(record!.targetsByFid.get("137")).toMatchObject({ url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC, `&c=${firstUsable}`) });
  });

  test("gives a repeated format id a numeric suffix instead of replacing the first format", async () => {
    // Two audio tracks with the same itag and no language or track id build the same format id.
    const secondAudio140 = { ...AUDIO_140, url: googlevideoUrl(140, ADAPTIVE_EXPIRE_SEC, "&xtags=second") };
    const deps = makeDeps({ adaptive_formats: [VIDEO_137, AUDIO_140, secondAudio140] });

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(record).not.toBeNull();
    expect([...record!.targetsByFid.keys()]).toEqual(["137", "140", "140-2"]);
    expect(record!.targetsByFid.get("140")).toMatchObject({ url: AUDIO_140.url });
    expect(record!.targetsByFid.get("140-2")).toMatchObject({ url: secondAudio140.url });
  });

  test("maps the player response's storyboards, with defaults for missing fields, when the hints carry none", async () => {
    const fullBoard = { template_url: "https://i.ytimg.com/sb/abc123XYZ99/storyboard3_L1/M$M.jpg", thumbnail_width: 80, thumbnail_height: 45, thumbnail_count: 100, interval: 1000, columns: 10, rows: 10 };
    const bareBoard = { template_url: "https://i.ytimg.com/sb/abc123XYZ99/storyboard3_L2/M$M.jpg" };
    const deps = makeDeps({ adaptive_formats: [VIDEO_137, AUDIO_140] }, { storyboards: { boards: [fullBoard, bareBoard] } });

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(record!.storyboards).toEqual([
      fullBoard,
      { template_url: bareBoard.template_url, thumbnail_width: 160, thumbnail_height: 90, thumbnail_count: 0, interval: 0, columns: 5, rows: 5 },
    ]);
  });

  test("keeps the hinted storyboards over the player response's", async () => {
    const deps = makeDeps(
      { adaptive_formats: [VIDEO_137, AUDIO_140] },
      { storyboards: { boards: [{ template_url: "https://i.ytimg.com/sb/abc123XYZ99/storyboard3_L2/M$M.jpg" }] } },
    );
    const hints = makeEmptyHints();
    hints.storyboards = [
      { template_url: "https://i.ytimg.com/sb/abc123XYZ99/storyboard3_L1/M$M.jpg", thumbnail_width: 80, thumbnail_height: 45, thumbnail_count: 100, interval: 1000, columns: 10, rows: 10 },
    ];

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(hints), deps);

    expect(record!.storyboards).toEqual(hints.storyboards);
  });

  // Sessions s0, s1, ... in the order the provider starts them. Each one names itself in its stream
  // URLs, and the upstream answers the probe of a stream's last byte with statusOf(session).
  function makeSessionDeps(statusOf: (session: number) => number) {
    let current = 0;
    const probes: string[] = [];
    const clients = Array.from({ length: 10 }, (_, session) => ({
      getBasicInfo: async () => ({
        playability_status: { status: "OK" },
        basic_info: { duration: 10 },
        streaming_data: {
          adaptive_formats: [VIDEO_137, AUDIO_140].map((f) => ({ ...f, url: `${f.url}&session=${session}` })),
        },
      }),
    }));
    const deps = {
      innertubeProvider: {
        getClient: async () => clients[current],
        discardClient: (client: unknown) => {
          if (client === clients[current]) current++;
        },
      } as unknown as AnonymousInnertubeProvider,
      fetchRaw: async (input: string | URL | Request, init?: RequestInit) => {
        const session = Number(new URL(input.toString()).searchParams.get("session"));
        probes.push(`s${session} ${new Headers(init?.headers).get("range")}`);
        const status = statusOf(session);
        if (status === 0) throw new Error("connection reset");
        return new Response("x", { status });
      },
      logger: noopLogger,
      nextRecordGen: () => 1,
    };
    return { deps, probes };
  }

  test.each([
    ["keeps a session whose streams are served to the end", () => 206, 0, 1],
    ["replaces sessions that refuse the end of a stream until one serves it", (session: number) => (session < 2 ? 403 : 206), 2, 3],
    ["uses the last answer when every session refuses the end of a stream", () => 403, 4, 4],
    ["keeps the session when the probe gets another error status", () => 503, 0, 1],
    ["keeps the session when the probe fails without an answer", () => 0, 0, 1],
  ])("%s", async (_name, statusOf, usedSession, probeCount) => {
    const { deps, probes } = makeSessionDeps(statusOf);

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(record!.targetsByFid.get("137")).toMatchObject({ url: `${VIDEO_137.url}&session=${usedSession}` });
    expect(probes).toEqual(Array.from({ length: probeCount }, (_, session) => `s${session} bytes=999-999`));
  });

  test.each([
    ["cannot be started", async () => { throw new Error("bootstrap failed"); }],
    ["has no usable answer", async () => ({ getBasicInfo: async () => loginRequired() })],
  ])("uses the limited session's answer, without another probe, when its replacement %s", async (_name, getReplacement) => {
    const { deps, probes } = makeSessionDeps(() => 403);
    const { getClient } = deps.innertubeProvider;
    let calls = 0;
    deps.innertubeProvider.getClient = async () => (calls++ === 0 ? getClient() : getReplacement()) as any;

    const record = await tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);

    expect(record!.targetsByFid.get("137")).toMatchObject({ url: `${VIDEO_137.url}&session=0` });
    expect(probes).toEqual(["s0 bytes=999-999"]);
    expect(calls).toBe(2);
  });

  test("uses the limited session's answer when its replacement takes longer than five seconds", async () => {
    jest.useFakeTimers();
    try {
      const { deps } = makeSessionDeps(() => 403);
      const { getClient } = deps.innertubeProvider;
      let calls = 0;
      let replacementRequested!: () => void;
      const requested = new Promise<void>((resolve) => { replacementRequested = resolve; });
      deps.innertubeProvider.getClient = () => {
        if (calls++ === 0) return getClient();
        replacementRequested();
        return new Promise(() => {});
      };

      const pending = tryFastInnertubeDirect(VIDEO_ID, "http://127.0.0.1:8787", Promise.resolve(makeEmptyHints()), deps);
      await requested;
      jest.advanceTimersByTime(5_000);

      expect((await pending)!.targetsByFid.get("137")).toMatchObject({ url: `${VIDEO_137.url}&session=0` });
    } finally {
      jest.useRealTimers();
    }
  });
});
