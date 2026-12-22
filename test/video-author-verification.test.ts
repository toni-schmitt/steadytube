import { expect, mock, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Parser } from "youtubei.js";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

const channelId = "UCSMOQeBJ2RAnuFungnQOxLg";
const otherId = "UC1234567890123456789012";
const channel = { channel: "Blender", channel_id: channelId };
const verified = "BADGE_STYLE_TYPE_VERIFIED";

function watchOwner(browseId: string | undefined, ...styles: string[]) {
  return Parser.parseItem({
    videoSecondaryInfoRenderer: {
      owner: {
        videoOwnerRenderer: {
          title: { runs: [{ text: "Blender", navigationEndpoint: { browseEndpoint: { browseId } } }] },
          badges: styles.map(style => ({ metadataBadgeRenderer: { style } })),
        },
      },
    },
  });
}

test.each([
  ["the watch owner is verified", watchOwner(channelId, verified), channel, true],
  ["the watch owner is a verified artist", watchOwner(channelId, "BADGE_STYLE_TYPE_VERIFIED_ARTIST"), channel, true],
  ["the watch owner has no badge", watchOwner(channelId), { ...channel, channel_is_verified: false }, false],
  ["the watch owner is missing", undefined, channel, false],
  ["the verified owner has no ID", watchOwner(undefined, verified), channel, false],
  ["a different channel has the same name", watchOwner(otherId, verified), channel, false],
  ["only yt-dlp reports verification", undefined, { ...channel, channel_is_verified: true }, true],
  ["the video has no channel ID", watchOwner(channelId, verified), { channel_id: "", channel_is_verified: true }, false],
])("video author verification when %s", async (_case, secondaryInfo, ytChannel, expected) => {
  const { deps } = makeFakeVideoSource();
  const client = await deps.innertube.getClient();
  const getInfo = mock(async (id: string) => ({
    ...await client.getInfo(id),
    basic_info: { channel_id: channelId },
    secondary_info: secondaryInfo,
  }));
  deps.innertube = { getClient: async () => ({ getInfo }) } as unknown as AnonymousInnertubeProvider;
  const extract = deps.ytDlp.extractVideoInfo;
  deps.ytDlp.extractVideoInfo = async (...args) => ({ ...await extract(...args), ...ytChannel });

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-video-author-"));
  const app = createApp(makeTestConfig(cacheDir, { authEnabled: false }), deps);
  try {
    const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/aqz-KE-bpKQ"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ authorId: ytChannel.channel_id, authorVerified: expected });
    expect(getInfo).toHaveBeenCalledTimes(1);
  } finally {
    app.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
