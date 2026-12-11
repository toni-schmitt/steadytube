import { describe, expect, test } from "bun:test";
import type { InnertubeMetaHints } from "../src/media/innertube-hints.ts";
import { collectCaptions } from "../src/media/invidious-payload.ts";
import type { CaptionTrackRef } from "../src/media/stream-target.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";

function makeHints(captions: CaptionTrackRef[] = []): InnertubeMetaHints {
  return {
    rangesByKey: new Map(),
    rangesByItag: new Map(),
    colorByItag: new Map(),
    projectionByItag: new Map(),
    authorThumbnails: [],
    subCountText: "",
    genre: "",
    isFamilyFriendly: true,
    recommendedVideos: [],
    storyboards: [],
    captions,
  };
}

describe("collectCaptions", () => {
  test("lists the WebVTT entry of each subtitle language and skips languages without one", () => {
    const ytInfo: YtDlpVideoInfo = {
      id: "abc123XYZ99",
      subtitles: {
        en: [
          { ext: "json3", url: "https://example.test/en.json3" },
          { ext: "vtt", url: "https://example.test/en.vtt", name: "English" },
        ],
        // yt-dlp lists the live chat replay of a past stream as a subtitle language.
        live_chat: [{ ext: "json", url: "https://example.test/live_chat.json" }],
        fr: [{ ext: "srv3", url: "https://example.test/fr.srv3" }],
      },
      automatic_captions: { de: [{ ext: "vtt", url: "https://example.test/de-auto.vtt" }] },
    };

    expect(collectCaptions(ytInfo, makeHints())).toEqual([
      { label: "English", languageCode: "en", url: "https://example.test/en.vtt" },
    ]);
  });

  test("falls back to the WebVTT auto captions of the common languages when no subtitle is WebVTT", () => {
    const automaticCaptions: YtDlpVideoInfo["automatic_captions"] = {
      "en-orig": [{ ext: "vtt", url: "https://example.test/en-orig.vtt" }],
      de: [
        { ext: "srv1", url: "https://example.test/de.srv1" },
        { ext: "vtt", url: "https://example.test/de.vtt" },
      ],
      ja: [{ ext: "json3", url: "https://example.test/ja.json3" }],
      it: [{ ext: "vtt", url: "https://example.test/it.vtt" }],
    };
    const expected = [
      { label: "en-orig (auto-generated)", languageCode: "en-orig", url: "https://example.test/en-orig.vtt" },
      { label: "de (auto-generated)", languageCode: "de", url: "https://example.test/de.vtt" },
    ];
    const liveChatOnly = { live_chat: [{ ext: "json", url: "https://example.test/live_chat.json" }] };

    expect(collectCaptions({ id: "abc123XYZ99", automatic_captions: automaticCaptions }, makeHints())).toEqual(expected);
    expect(
      collectCaptions({ id: "abc123XYZ99", subtitles: liveChatOnly, automatic_captions: automaticCaptions }, makeHints()),
    ).toEqual(expected);
  });

  test("leaves out auto captions when InnerTube lists caption tracks", () => {
    const innertubeTrack = { label: "English", languageCode: "en", url: "https://example.test/innertube-en" };
    const ytInfo: YtDlpVideoInfo = {
      id: "abc123XYZ99",
      automatic_captions: { en: [{ ext: "vtt", url: "https://example.test/en-auto.vtt" }] },
    };

    expect(collectCaptions(ytInfo, makeHints([innertubeTrack]))).toEqual([innertubeTrack]);
  });
});
