import { describe, expect, test } from "bun:test";
import { Parser } from "youtubei.js";
// Importing client registers the ChannelAwareLockupView runtime parser with youtubei.js
import "../src/innertube/client.ts";
import {
  buildProxyPlaybackUrl,
  buildStaticDashMpdXml,
  buildStoryboardWebVtt,
  descriptionToHtml,
  mapCommentThreadToInvidious,
  mapSearchResultNode,
  mapSearchResultsList,
  mapYoutubeiVideoNode,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  parseDurationTextToSeconds,
  parseRelativeTimeToUnixSec,
  parseScheduledTimeToUnixSec,
} from "../src/innertube/mappers.ts";
import { mapSearchFilters } from "../src/routes/browse.ts";

describe("Invidious mappers for FreeTube 0.26.0 schema", () => {
  test("normalizeAuthorThumbnails always provides at least 4 entries for FreeTube index accesses [0..3]", () => {
    const fromEmpty = normalizeAuthorThumbnails([], "http://127.0.0.1:8787");
    expect(fromEmpty.length).toBeGreaterThanOrEqual(4);
    expect(fromEmpty[3]!.url).toContain("http://127.0.0.1:8787/ggpht/");

    const fromOne = normalizeAuthorThumbnails(
      [{ url: "https://yt3.ggpht.com/abc=s88-c-k", width: 88, height: 88 }],
      "http://127.0.0.1:8787",
    );
    expect(fromOne.length).toBeGreaterThanOrEqual(4);
    expect(fromOne[0]!.url).toBe("http://127.0.0.1:8787/ggpht/abc=s88-c-k");
    expect(fromOne[3]!.url).toContain("http://127.0.0.1:8787/ggpht/abc=s176");
  });

  test("mapCommentThreadToInvidious provides BOTH singular authorThumbnail (FreeTube Oq) and authorThumbnails", () => {
    const mapped = mapCommentThreadToInvidious(
      {
        comment: {
          comment_id: "Ugz123",
          author: {
            name: "Alice",
            id: "UC1234567890123456789012",
            thumbnails: [{ url: "https://yt3.ggpht.com/avatar=s88", width: 88, height: 88 }],
          },
          content: { text: "Great video!" },
          published_time: "2 days ago",
          like_count: "1.2K",
          reply_count: 3,
          is_pinned: true,
          author_is_channel_owner: false,
          is_hearted: true,
        },
      },
      "http://127.0.0.1:8787",
      "reply_tok_1",
    );

    expect(mapped).not.toBeNull();
    expect(mapped!.authorThumbnail).toContain("http://127.0.0.1:8787/ggpht/avatar");
    expect(mapped!.authorThumbnails.length).toBeGreaterThanOrEqual(4);
    expect(mapped!.likeCount).toBe(1200);
    expect(mapped!.isPinned).toBe(true);
    expect(mapped!.creatorHeart).toBeDefined();
    expect(mapped!.replies).toEqual({ replyCount: 3, continuation: "reply_tok_1" });
  });

  test("buildProxyPlaybackUrl includes dur, expire, clen, itag, fid, v, and xtags required by FreeTube Vq()", () => {
    const urlStr = buildProxyPlaybackUrl({
      origin: "http://127.0.0.1:8787",
      videoId: "dQw4w9WgXcQ",
      formatId: "140-drc",
      itag: 140,
      durSec: 212.5,
      expireSec: 1800000000,
      clen: 3456789,
      xtags: "acont=original:drc=1:lang=en",
    });

    const u = new URL(urlStr);
    expect(u.origin).toBe("http://127.0.0.1:8787");
    expect(u.pathname).toBe("/videoplayback");
    expect(u.searchParams.get("v")).toBe("dQw4w9WgXcQ");
    expect(u.searchParams.get("fid")).toBe("140-drc");
    expect(u.searchParams.get("itag")).toBe("140");
    expect(u.searchParams.get("dur")).toBe("212.500");
    expect(u.searchParams.get("expire")).toBe("1800000000");
    expect(u.searchParams.get("clen")).toBe("3456789");
    expect(u.searchParams.get("xtags")).toBe("acont=original:drc=1:lang=en");
  });

  test("buildStaticDashMpdXml emits valid MPD with SegmentBase init/index ranges", () => {
    const xml = buildStaticDashMpdXml(120, [
      {
        index: "741-1500",
        init: "0-740",
        bitrate: "2500000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=137&itag=137&dur=120.000&expire=1900000000",
        itag: "137",
        type: 'video/mp4; codecs="avc1.640028"',
        clen: "10000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "avc1.640028",
        size: "1920x1080",
        fps: 30,
        qualityLabel: "1080p",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140&itag=140&dur=120.000&expire=1900000000",
        itag: "140",
        type: 'audio/mp4; codecs="mp4a.40.2"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "mp4a.40.2",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "44100",
        audioChannels: 2,
      },
    ]);

    expect(xml).toContain('mediaPresentationDuration="PT120.000S"');
    expect(xml).toContain('indexRange="741-1500"');
    expect(xml).toContain('<Initialization range="0-740"/>');
    expect(xml).toContain('width="1920" height="1080"');
    expect(xml).toContain('value="2"');
    expect(xml).not.toContain(' lang="');
  });

  test("buildStaticDashMpdXml separates audio AdaptationSets by language and keeps same-language bitrates together", () => {
    const xml = buildStaticDashMpdXml(120, [
      {
        index: "741-1500",
        init: "0-740",
        bitrate: "2500000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=137&itag=137",
        itag: "137",
        type: 'video/mp4; codecs="avc1.640028"',
        clen: "10000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "avc1.640028",
        size: "1920x1080",
        fps: 30,
        qualityLabel: "1080p",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=251-en-US&itag=251",
        itag: "251",
        type: 'audio/webm; codecs="opus"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "en-US",
      },
      {
        index: "501-900",
        init: "0-500",
        bitrate: "50000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=249-en-us&itag=249",
        itag: "249",
        type: 'audio/webm; codecs="opus"',
        clen: "500000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_LOW",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "en-us",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=251-es&itag=251",
        itag: "251",
        type: 'audio/webm; codecs="opus"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "es",
      },
    ]);

    const adaptationSets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(adaptationSets.length).toBe(3);

    const videoSet = adaptationSets[0]!;
    expect(videoSet[1]).toContain('mimeType="video/mp4"');
    expect(videoSet[1]).not.toContain("lang=");

    const enSet = adaptationSets[1]!;
    expect(enSet[1]).toContain('mimeType="audio/webm"');
    expect(enSet[1]).toContain('lang="en-US"');
    expect(enSet[2]).toContain("fid=251-en-US");
    expect(enSet[2]).toContain("fid=249-en-us");
    expect(enSet[2]).not.toContain("fid=251-es");

    const esSet = adaptationSets[2]!;
    expect(esSet[1]).toContain('mimeType="audio/webm"');
    expect(esSet[1]).toContain('lang="es"');
    expect(esSet[2]).toContain("fid=251-es");
    expect(esSet[2]).not.toContain("fid=251-en-US");

    const repIds = [...xml.matchAll(/<Representation\s+id="([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(repIds).size).toBe(repIds.length);
  });

  test("buildStaticDashMpdXml separates same-language audio variants (original, descriptive, DRC, VB) and emits DASH Roles", () => {
    const baseAudio = {
      index: "601-1000",
      init: "0-600",
      bitrate: "128000",
      itag: "251",
      type: 'audio/webm; codecs="opus"',
      clen: "1000000",
      lmt: "0",
      projectionType: "RECTANGULAR",
      container: "webm",
      encoding: "opus",
      audioQuality: "AUDIO_QUALITY_MEDIUM",
      audioSampleRate: "48000",
      audioChannels: 2,
      language: "en-US",
    };

    const xml = buildStaticDashMpdXml(120, [
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=orig-hi", audioTrackId: "en-US.4" },
      { ...baseAudio, itag: "249", bitrate: "50000", url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=orig-lo", audioTrackId: "en-US.4" },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=desc", audioTrackId: "en-US.2", audioRoles: ["description"] },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=drc", audioTrackId: "en-US.4:drc", audioRoles: ["enhanced-audio-intelligibility"], audioLabel: "Stable Volume" },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=vb", audioTrackId: "en-US.4:vb", audioRoles: ["enhanced-audio-intelligibility"], audioLabel: "Voice Boost" },
    ]);

    const sets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(sets.length).toBe(4);
    expect(sets[0]![1]).toContain('lang="en-US"');
    expect(sets[0]![2]).toContain("fid=orig-hi");
    expect(sets[0]![2]).toContain("fid=orig-lo");
    expect(sets[0]![2]).not.toContain("fid=desc");
    expect(sets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>');
    expect(sets[1]![2]).toContain("fid=desc");
    expect(sets[1]![2]!.indexOf("<Role")).toBeLessThan(sets[1]![2]!.indexOf("<Representation"));
    expect(sets[2]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
    expect(sets[2]![2]).toContain("<Label>Stable Volume</Label>");
    expect(sets[2]![2]!.indexOf("<Label>")).toBeLessThan(sets[2]![2]!.indexOf("<Role"));
    expect(sets[2]![2]!.indexOf("<Role")).toBeLessThan(sets[2]![2]!.indexOf("<Representation"));
    expect(sets[2]![2]).toContain("fid=drc");
    expect(sets[2]![2]).not.toContain("fid=vb");
    expect(sets[3]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
    expect(sets[3]![2]).toContain("<Label>Voice Boost</Label>");
    expect(sets[3]![2]).toContain("fid=vb");
  });

  test("buildStaticDashMpdXml emits default/original audio AdaptationSet first with Role=main", () => {
    const baseAudio = {
      index: "601-1000",
      init: "0-600",
      bitrate: "128000",
      itag: "140",
      type: 'audio/mp4; codecs="mp4a.40.2"',
      clen: "1000000",
      lmt: "0",
      projectionType: "RECTANGULAR",
      container: "mp4",
      encoding: "mp4a.40.2",
      audioQuality: "AUDIO_QUALITY_MEDIUM",
      audioSampleRate: "44100",
      audioChannels: 2,
    };

    const xml = buildStaticDashMpdXml(120, [
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140-fr", language: "fr", audioRoles: ["dub"] },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140-en", language: "en", isDefaultAudio: true },
    ]);

    const sets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(sets.length).toBe(2);
    expect(sets[0]![1]).toContain('lang="en"');
    expect(sets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
    expect(sets[0]![2]).toContain("fid=140-en");
    expect(sets[1]![1]).toContain('lang="fr"');
    expect(sets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>');
    expect(sets[1]![2]).toContain("fid=140-fr");
  });

  test("buildStoryboardWebVtt generates WebVTT cues with rewritten IPv4 proxy URLs", () => {
    const vtt = buildStoryboardWebVtt(
      [
        {
          template_url: "https://i.ytimg.com/sb/abc/storyboard3_L2/M$M.jpg?sqp=1",
          thumbnail_width: 160,
          thumbnail_height: 90,
          thumbnail_count: 3,
          interval: 2000,
          columns: 2,
          rows: 2,
        },
      ],
      6,
      90,
      "http://127.0.0.1:8787",
    );

    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:00.000 --> 00:00:02.000");
    expect(vtt).toContain("http://127.0.0.1:8787/ggpht/sb/abc/storyboard3_L2/M0.jpg?sqp=1#xywh=0,0,160,90");
    expect(vtt).toContain("#xywh=160,0,160,90");
    expect(vtt).toContain("#xywh=0,90,160,90");
  });

  test("helper parsers handle compact counts, durations, relative times, and HTML escaping", () => {
    expect(parseCompactNumber("1.25M subscribers")).toBe(1_250_000);
    expect(parseCompactNumber("45,678 views")).toBe(45_678);
    expect(parseDurationTextToSeconds("1:02:03")).toBe(3723);
    expect(parseDurationTextToSeconds("12:34")).toBe(754);

    const fixedNow = 1_700_000_000_000;
    expect(parseRelativeTimeToUnixSec("3 hours ago", fixedNow)).toBe(1_700_000_000 - 3 * 3600);
    expect(parseRelativeTimeToUnixSec("1d ago", fixedNow)).toBe(1_700_000_000 - 86400);
    expect(parseRelativeTimeToUnixSec("4d ago", fixedNow)).toBe(1_700_000_000 - 4 * 86400);
    expect(parseRelativeTimeToUnixSec("3mo ago", fixedNow)).toBe(1_700_000_000 - 90 * 86400);
    expect(parseRelativeTimeToUnixSec("1y ago", fixedNow)).toBe(1_700_000_000 - 365 * 86400);
    expect(parseRelativeTimeToUnixSec("12m ago", fixedNow)).toBe(1_700_000_000 - 12 * 60);
    expect(parseRelativeTimeToUnixSec("2h ago", fixedNow)).toBe(1_700_000_000 - 2 * 3600);
    expect(parseRelativeTimeToUnixSec("yesterday", fixedNow)).toBe(1_700_000_000 - 86400);
    expect(descriptionToHtml("Check <script> & https://example.com\nLine 2")).toBe(
      'Check &lt;script&gt; &amp; <a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a><br>Line 2',
    );
    // Adjacent escaped quotes/brackets must NOT be swallowed into href, while &amp; query params stay intact
    expect(descriptionToHtml('See "https://example.com/p?a=1&b=2" and <https://example.org>')).toBe(
      'See &quot;<a href="https://example.com/p?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/p?a=1&amp;b=2</a>&quot; and &lt;<a href="https://example.org" target="_blank" rel="noopener noreferrer">https://example.org</a>&gt;',
    );
  });

  test("maps channel-page 1-row LockupView and watch-next 2-row LockupView accurately", () => {
    const channelNode = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "f0KK_4AaqLQ",
      metadata: {
        title: { text: "I Played GTA VI at 60 FPS" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "1.7M" } },
                { text: { text: "1d ago" } },
              ],
            },
          ],
        },
      },
      content_image: {
        overlays: [{ badges: [{ text: "16:48" }] }],
      },
    };

    const mappedCh = mapYoutubeiVideoNode(channelNode, "http://127.0.0.1:8787", {
      author: "Linus Tech Tips",
      authorId: "UCXuqSBlHAE6Xw-yeJA0Tunw",
    });
    expect(mappedCh).not.toBeNull();
    expect(mappedCh!.author).toBe("Linus Tech Tips");
    expect(mappedCh!.authorId).toBe("UCXuqSBlHAE6Xw-yeJA0Tunw");
    expect(mappedCh!.viewCount).toBe(1_700_000);
    expect(mappedCh!.lengthSeconds).toBe(16 * 60 + 48);
    expect(mappedCh!.publishedText).toBe("1d ago");
    expect(Math.floor(Date.now() / 1000) - mappedCh!.published).toBeGreaterThanOrEqual(86000);

    const recNode = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "abc123XYZ00",
      metadata: {
        title: { text: "Related Video" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "TechLinked", endpoint: { payload: { browseId: "UCeeFfhMcJa1kjtfZAGskOCA" } } } },
              ],
            },
            {
              metadata_parts: [
                { text: { text: "284K views" } },
                { text: { text: "3d ago" } },
              ],
            },
          ],
        },
      },
      content_image: {
        overlays: [{ badges: [{ text: "12:32" }] }],
      },
    };
    const mappedRec = mapYoutubeiVideoNode(recNode, "http://127.0.0.1:8787");
    expect(mappedRec).not.toBeNull();
    expect(mappedRec!.author).toBe("TechLinked");
    expect(mappedRec!.authorId).toBe("UCeeFfhMcJa1kjtfZAGskOCA");
    expect(mappedRec!.viewCount).toBe(284_000);
    expect(mappedRec!.publishedText).toBe("3d ago");
  });

  test("maps 2026 search LockupView(VIDEO) with avatar_stack author, views, age, and description", () => {
    const searchVideoLockup = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "jI25v3pp5aY",
      metadata: {
        title: { text: "So about Antigravity..." },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                {
                  text: null,
                  avatar_stack: {
                    type: "AvatarStackView",
                    avatars: [],
                    text: {
                      text: "Theo - t3․gg",
                      endpoint: {
                        payload: {
                          browseId: "UCbRP3c757lWg9M-U7TyEkXA",
                          canonicalBaseUrl: "/@theo",
                        },
                      },
                    },
                  },
                },
                { text: { text: "210K" }, avatar_stack: null },
                { text: { text: "3d ago" }, avatar_stack: null },
              ],
              badges: [],
            },
            { badges: [] },
            {
              metadata_parts: [
                {
                  text: {
                    text: "Google is not banning people because of T3 code...",
                  },
                  avatar_stack: null,
                },
              ],
              badges: [],
            },
            { badges: [] },
            { badges: [{ text: "4K", style: "BADGE_MEDIA" }] },
          ],
        },
        image: {
          type: "DecoratedAvatarView",
          a11y_label: "Go to channel Theo - t3․gg",
          renderer_context: {
            command_context: {
              on_tap: {
                payload: { browseId: "UCbRP3c757lWg9M-U7TyEkXA" },
              },
            },
          },
        },
      },
      content_image: {
        overlays: [{ badges: [{ text: "16:34" }] }, { badges: [{ text: "New" }] }],
      },
    };

    const mapped = mapSearchResultNode(searchVideoLockup, "http://127.0.0.1:8787");
    expect(mapped).not.toBeNull();
    expect(mapped!.type).toBe("video");
    if (mapped!.type !== "video") throw new Error("expected video");
    expect(mapped!.videoId).toBe("jI25v3pp5aY");
    expect(mapped!.title).toBe("So about Antigravity...");
    expect(mapped!.author).toBe("Theo - t3․gg");
    expect(mapped!.authorId).toBe("UCbRP3c757lWg9M-U7TyEkXA");
    expect(mapped!.authorUrl).toBe("/channel/UCbRP3c757lWg9M-U7TyEkXA");
    expect(mapped!.viewCount).toBe(210_000);
    expect(mapped!.viewCountText).toBe("210K");
    expect(mapped!.publishedText).toBe("3d ago");
    expect(Math.floor(Date.now() / 1000) - mapped!.published).toBeGreaterThanOrEqual(3 * 86400 - 5);
    expect(mapped!.lengthSeconds).toBe(16 * 60 + 34);
    expect(mapped!.description).toBe("Google is not banning people because of T3 code...");
    expect(mapped!.liveNow).toBe(false);
    expect(mapped!.isUpcoming).toBe(false);

    // Live stream LockupView detection
    const liveLockup = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "live1234567",
      metadata: {
        title: { text: "Lofi Beats 24/7" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                {
                  text: null,
                  avatar_stack: { text: { text: "Lofi Girl", endpoint: { payload: { browseId: "UCSJ4gkVC6NrvII8umztf0Ow" } } } },
                },
                { text: { text: "24K watching" } },
              ],
              badges: [{ text: "LIVE", style: "BADGE_LIVE" }],
            },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "LIVE", style: "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE" }] }] },
    };
    const mappedLive = mapSearchResultNode(liveLockup, "http://127.0.0.1:8787");
    expect(mappedLive).not.toBeNull();
    if (mappedLive!.type !== "video") throw new Error("expected video");
    expect(mappedLive!.author).toBe("Lofi Girl");
    expect(mappedLive!.viewCount).toBe(24_000);
    expect(mappedLive!.liveNow).toBe(true);
  });

  test("parses and maps raw YouTube LockupView(CHANNEL) including channel avatars and verified badge", () => {
    const rawChannelLockup = {
      lockupViewModel: {
        contentId: "UCbRP3c757lWg9M-U7TyEkXA",
        contentType: "LOCKUP_CONTENT_TYPE_CHANNEL",
        contentImage: {
          decoratedAvatarViewModel: {
            avatar: {
              avatarViewModel: {
                image: {
                  sources: [
                    {
                      url: "//yt3.ggpht.com/Y6jut5A-test=s88-c-k-c0x00ffffff-no-rj-mo",
                      width: 88,
                      height: 88,
                    },
                    {
                      url: "//yt3.ggpht.com/Y6jut5A-test=s176-c-k-c0x00ffffff-no-rj-mo",
                      width: 176,
                      height: 176,
                    },
                  ],
                },
                avatarImageSize: "AVATAR_SIZE_XXL",
              },
            },
            a11yLabel: "Go to channel",
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            title: {
              content: "Theo - t3․gg",
              attachmentRuns: [
                {
                  startIndex: 12,
                  length: 0,
                  element: {
                    type: {
                      imageType: {
                        image: {
                          sources: [
                            {
                              clientResource: { imageName: "CHECK_CIRCLE_FILLED" },
                              width: 14,
                              height: 14,
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              ],
            },
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [
                  {
                    metadataParts: [
                      { text: { content: "@theo" } },
                      { text: { content: "587K subscribers" } },
                    ],
                  },
                  {
                    metadataParts: [
                      { text: { content: "Software dev, AI nerd, creator of T3 Code :)" } },
                    ],
                  },
                ],
                delimiter: " • ",
              },
            },
          },
        },
        rendererContext: {
          commandContext: {
            onTap: {
              innertubeCommand: {
                browseEndpoint: {
                  browseId: "UCbRP3c757lWg9M-U7TyEkXA",
                  canonicalBaseUrl: "/@theo",
                },
              },
            },
          },
        },
      },
    };

    const parsed = Parser.parseItem(rawChannelLockup);
    expect(parsed).not.toBeNull();
    expect(parsed!.type).toBe("LockupView");

    const mapped = mapSearchResultNode(parsed, "http://127.0.0.1:8787");
    expect(mapped).not.toBeNull();
    expect(mapped!.type).toBe("channel");
    if (mapped!.type !== "channel") throw new Error("expected channel");
    expect(mapped!.author).toBe("Theo - t3․gg");
    expect(mapped!.authorId).toBe("UCbRP3c757lWg9M-U7TyEkXA");
    expect(mapped!.authorUrl).toBe("/channel/UCbRP3c757lWg9M-U7TyEkXA");
    expect(mapped!.channelHandle).toBe("@theo");
    expect(mapped!.authorVerified).toBe(true);
    expect(mapped!.subCount).toBe(587_000);
    expect(mapped!.description).toBe("Software dev, AI nerd, creator of T3 Code :)");
    expect(mapped!.authorThumbnails.length).toBeGreaterThanOrEqual(4);
    expect(mapped!.authorThumbnails[0]!.url).toContain("http://127.0.0.1:8787/ggpht/Y6jut5A-test=s88");
    expect(mapped!.authorThumbnails[1]!.url).toContain("http://127.0.0.1:8787/ggpht/Y6jut5A-test=s176");
  });

  test("mapSearchFilters translates Invidious query params to youtubei.js v18 SearchFilters", () => {
    expect(
      mapSearchFilters(
        new URL(
          "http://127.0.0.1:8787/api/v1/search?q=theo&type=channel&sort_by=view_count&date=week&duration=long&features=4k,hd,live",
        ),
      ),
    ).toEqual({
      prioritize: "popularity",
      upload_date: "week",
      duration: "over_twenty_mins",
      type: "channel",
      features: ["4k", "hd", "live"],
    });

    expect(
      mapSearchFilters(
        new URL(
          "http://127.0.0.1:8787/api/v1/search?q=theo&type=shorts&duration=short&sort_by=relevance",
        ),
      ),
    ).toEqual({
      prioritize: "relevance",
      duration: "under_three_mins",
      type: "shorts",
    });

    expect(
      mapSearchFilters(new URL("http://127.0.0.1:8787/api/v1/search?q=theo&type=all&duration=all")),
    ).toEqual({});

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=cc"),
      ),
    ).toEqual({
      features: ["creative_commons"],
    });

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=subtitles"),
      ),
    ).toEqual({
      features: ["subtitles"],
    });

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=live,commons,livestream,fourk"),
      ),
    ).toEqual({
      features: ["4k", "creative_commons", "live"],
    });

    expect(
      mapSearchFilters(new URL("http://127.0.0.1:8787/api/v1/search?q=theo&sort=views")),
    ).toEqual({
      prioritize: "popularity",
    });
  });

  test("preserves unlinked two-row LockupView byline (including numeric names) and mixed stats rows", () => {
    const unlinkedCreator = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "vidCreator01",
      metadata: {
        title: { text: "Playlist Item" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Actual Creator" } }] },
            { metadata_parts: [{ text: { text: "56K views" } }, { text: { text: "3d ago" } }] },
          ],
        },
      },
    };
    const mapped1 = mapYoutubeiVideoNode(unlinkedCreator, "http://127.0.0.1:8787", {
      author: "Playlist Owner",
      authorId: "UCplaylistOwner0000000000",
    });
    expect(mapped1!.author).toBe("Actual Creator");
    expect(mapped1!.viewCount).toBe(56_000);
    expect(mapped1!.publishedText).toBe("3d ago");

    const mixedStatsRow = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "vidMixed0001",
      metadata: {
        title: { text: "Mixed Stats Row Video" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Creator" } }] },
            {
              metadata_parts: [
                { text: { text: "123 views" } },
                { text: { text: "3d ago" } },
                { text: { text: "New" } },
              ],
            },
          ],
        },
      },
    };
    const mappedMixed = mapYoutubeiVideoNode(mixedStatsRow, "http://127.0.0.1:8787");
    expect(mappedMixed!.author).toBe("Creator");
    expect(mappedMixed!.viewCount).toBe(123);
    expect(mappedMixed!.viewCountText).toBe("123 views");
    expect(mappedMixed!.publishedText).toBe("3d ago");
    expect(mappedMixed!.description).toBe("");

    const numericCreator = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "vidNumeric01",
      metadata: {
        title: { text: "Numeric Channel Video" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "42" } }] },
            { metadata_parts: [{ text: { text: "56K views" } }, { text: { text: "3d ago" } }] },
          ],
        },
      },
    };
    const mapped2 = mapYoutubeiVideoNode(numericCreator, "http://127.0.0.1:8787", {
      author: "Playlist Owner",
      authorId: "UCplaylistOwner0000000000",
    });
    expect(mapped2!.author).toBe("42");
    expect(mapped2!.viewCount).toBe(56_000);
    expect(mapped2!.viewCountText).toBe("56K views");
    expect(mapped2!.publishedText).toBe("3d ago");
  });

  test("handles upcoming premiereTimestamp, badge-only upcoming cards, and live PREMIERE badge_style", () => {
    // 1. Upcoming LockupView with scheduled timestamp emits premiereTimestamp in UTC seconds
    const scheduledUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcom123456",
      metadata: {
        title: { text: "Big Launch Event" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: null, avatar_stack: { text: { text: "Creator", endpoint: { payload: { browseId: "UC1111111111111111111111" } } } } },
                { text: { text: "450 waiting" } },
                { text: { text: "Premieres Dec 5, 2026, 3:00 PM" } },
              ],
            },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedScheduled = mapSearchResultNode(scheduledUpcoming, "http://127.0.0.1:8787");
    expect(mappedScheduled).not.toBeNull();
    if (mappedScheduled!.type !== "video") throw new Error("expected video");
    const expectedTs = Math.floor(Date.UTC(2026, 11, 5, 15, 0, 0) / 1000);
    expect(mappedScheduled!.isUpcoming).toBe(true);
    expect(mappedScheduled!.liveNow).toBe(false);
    expect(mappedScheduled!.premiereTimestamp).toBe(expectedTs);
    expect(mappedScheduled!.published).toBe(expectedTs);

    // 1b. Regional DD/MM/YYYY 24h format ("Premieres 14/08/2025, 13:00") and timezone-free ISO ("2026-12-05T15:00:00")
    const regionalUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomReg001",
      metadata: {
        title: { text: "Regional Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "EU Creator" } }] },
            { metadata_parts: [{ text: { text: "Premieres 14/08/2025, 13:00" } }] },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedRegional = mapSearchResultNode(regionalUpcoming, "http://127.0.0.1:8787");
    if (!mappedRegional || mappedRegional.type !== "video") throw new Error("expected video");
    const expectedRegTs = Math.floor(Date.UTC(2025, 7, 14, 13, 0, 0) / 1000);
    expect(mappedRegional.isUpcoming).toBe(true);
    expect(mappedRegional.premiereTimestamp).toBe(expectedRegTs);

    const isoNoTzUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomIso001",
      metadata: {
        title: { text: "ISO Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "UTC Creator" } }] },
            { metadata_parts: [{ text: { text: "Scheduled for 2026-12-05T15:00:00" } }] },
          ],
        },
      },
    };
    const mappedIso = mapSearchResultNode(isoNoTzUpcoming, "http://127.0.0.1:8787");
    if (!mappedIso || mappedIso.type !== "video") throw new Error("expected video");
    expect(mappedIso.isUpcoming).toBe(true);
    expect(mappedIso.premiereTimestamp).toBe(expectedTs);

    // 1c. Raw videoRenderer with future upcomingEventData.startTime and NO time-status overlay
    //     (youtubei.js Video.is_live returns true heuristically without an overlay; must stay upcoming unless explicitly LIVE)
    const futureSec = Math.floor(Date.now() / 1000) + 7200;
    const rawUpcomingVideo = Parser.parseItem({
      videoRenderer: {
        videoId: "rawUpcom001",
        title: { simpleText: "Scheduled Stream" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/rawUpcom001/hqdefault.jpg", width: 480, height: 360 }] },
        thumbnailOverlays: [],
        ownerText: { runs: [{ text: "Live Creator", navigationEndpoint: { browseEndpoint: { browseId: "UC4444444444444444444444" } } }] },
        upcomingEventData: { startTime: String(futureSec) },
      },
    });
    const mappedRawUpcoming = mapSearchResultNode(rawUpcomingVideo, "http://127.0.0.1:8787");
    if (!mappedRawUpcoming || mappedRawUpcoming.type !== "video") throw new Error("expected video");
    expect(mappedRawUpcoming.isUpcoming).toBe(true);
    expect(mappedRawUpcoming.liveNow).toBe(false);
    expect(mappedRawUpcoming.premiereTimestamp).toBe(futureSec);

    const rawLiveOverrideVideo = Parser.parseItem({
      videoRenderer: {
        videoId: "rawLive0001",
        title: { simpleText: "Now Live Stream" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/rawLive0001/hqdefault.jpg", width: 480, height: 360 }] },
        thumbnailOverlays: [],
        badges: [{ metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_LIVE_NOW", label: "LIVE" } }],
        ownerText: { runs: [{ text: "Live Creator" }] },
        upcomingEventData: { startTime: String(futureSec) },
      },
    });
    const mappedRawLive = mapSearchResultNode(rawLiveOverrideVideo, "http://127.0.0.1:8787");
    if (!mappedRawLive || mappedRawLive.type !== "video") throw new Error("expected video");
    expect(mappedRawLive.liveNow).toBe(true);
    expect(mappedRawLive.isUpcoming).toBe(false);

    // 2. Badge-only upcoming card without a scheduled time never emits undefined premiereTimestamp
    const badgeOnlyUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomBadge1",
      metadata: {
        title: { text: "Unscheduled Teaser" },
        metadata: { metadata_rows: [] },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedBadgeOnly = mapSearchResultNode(badgeOnlyUpcoming, "http://127.0.0.1:8787");
    expect(mappedBadgeOnly).not.toBeNull();
    if (mappedBadgeOnly!.type !== "video") throw new Error("expected video");
    expect(mappedBadgeOnly!.isUpcoming).toBe(false);
    expect(mappedBadgeOnly!.premiereTimestamp).toBeUndefined();

    // 3. Raw parsed lockupViewModel with PREMIERE badge + THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE as sole live signal
    const rawOnAirPremiere = {
      lockupViewModel: {
        contentId: "onAirPrem01",
        contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: "https://i.ytimg.com/vi/onAirPrem01/hqdefault.jpg", width: 480, height: 360 }] },
            overlays: [
              {
                thumbnailBottomOverlayViewModel: {
                  badges: [
                    {
                      thumbnailBadgeViewModel: {
                        text: "PREMIERE",
                        badgeStyle: "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE",
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            title: { content: "Live Premiere Now" },
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [
                  {
                    metadataParts: [{ text: { content: "Premiere Channel" } }],
                  },
                ],
              },
            },
          },
        },
      },
    };
    const parsedPremiere = Parser.parseItem(rawOnAirPremiere);
    const mappedPremiere = mapSearchResultNode(parsedPremiere, "http://127.0.0.1:8787");
    expect(mappedPremiere).not.toBeNull();
    if (mappedPremiere!.type !== "video") throw new Error("expected video");
    expect(mappedPremiere!.liveNow).toBe(true);
    expect(mappedPremiere!.isUpcoming).toBe(false);
  });

  test("does not mistake video descriptions or channel bios for dates or counts", () => {
    const videoWithTodayDesc = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "descToday01",
      metadata: {
        title: { text: "TypeScript Deep Dive" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: null, avatar_stack: { text: { text: "Dev Channel", endpoint: { payload: { browseId: "UC2222222222222222222222" } } } } },
                { text: { text: "12K views" } },
              ],
            },
            { badges: [] },
            {
              metadata_parts: [
                { text: { text: "Today I want to talk about TypeScript" } },
              ],
            },
          ],
        },
      },
    };
    const mappedVid = mapSearchResultNode(videoWithTodayDesc, "http://127.0.0.1:8787");
    if (!mappedVid || mappedVid.type !== "video") throw new Error("expected video");
    expect(mappedVid.publishedText).toBe("");
    expect(mappedVid.description).toBe("Today I want to talk about TypeScript");

    const channelWithVideosBio = {
      type: "LockupView",
      content_type: "CHANNEL",
      content_id: "UC3333333333333333333333",
      metadata: {
        title: { text: "Video Editor" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "@editor" } },
                { text: { text: "45K subscribers" } },
              ],
            },
            {
              metadata_parts: [
                { text: { text: "I have made 200 videos for others" } },
              ],
            },
          ],
        },
      },
    };
    const mappedCh = mapSearchResultNode(channelWithVideosBio, "http://127.0.0.1:8787");
    if (!mappedCh || mappedCh.type !== "channel") throw new Error("expected channel");
    expect(mappedCh.channelHandle).toBe("@editor");
    expect(mappedCh.subCount).toBe(45_000);
    expect(mappedCh.videoCount).toBe(0);
    expect(mappedCh.description).toBe("I have made 200 videos for others");
  });

  test("maps raw youtubei.js GridChannel, CompactChannel, GridShow, and duration-less Movie", () => {
    const rawGridChannel = Parser.parseItem({
      gridChannelRenderer: {
        channelId: "UCgrid000000000000000001",
        title: { simpleText: "Grid Creator" },
        subscriberCountText: { simpleText: "320K subscribers" },
        videoCountText: { simpleText: "150 videos" },
        thumbnail: {
          thumbnails: [{ url: "//yt3.ggpht.com/gridchan=s88", width: 88, height: 88 }],
        },
      },
    });
    const gridCh = mapSearchResultNode(rawGridChannel, "http://127.0.0.1:8787");
    if (!gridCh || gridCh.type !== "channel") throw new Error("expected channel");
    expect(gridCh.authorId).toBe("UCgrid000000000000000001");
    expect(gridCh.author).toBe("Grid Creator");
    expect(gridCh.subCount).toBe(320_000);
    expect(gridCh.videoCount).toBe(150);
    expect(gridCh.authorThumbnails[0]!.url).toContain("/ggpht/gridchan=s88");

    const rawCompactChannel = Parser.parseItem({
      compactChannelRenderer: {
        channelId: "UCcompact000000000000001",
        title: { simpleText: "Compact Creator" },
        subscriberCountText: { simpleText: "85K subscribers" },
        videoCountText: { simpleText: "40 videos" },
        thumbnail: {
          thumbnails: [{ url: "//yt3.ggpht.com/compactchan=s88", width: 88, height: 88 }],
        },
      },
    });
    const compactCh = mapSearchResultNode(rawCompactChannel, "http://127.0.0.1:8787");
    if (!compactCh || compactCh.type !== "channel") throw new Error("expected channel");
    expect(compactCh.authorId).toBe("UCcompact000000000000001");
    expect(compactCh.author).toBe("Compact Creator");
    expect(compactCh.subCount).toBe(85_000);
    expect(compactCh.videoCount).toBe(40);
    expect(compactCh.authorThumbnails[0]!.url).toContain("/ggpht/compactchan=s88");

    const rawCompactNoTitle = Parser.parseItem({
      compactChannelRenderer: {
        channelId: "UCcompact000000000000002",
        displayName: { simpleText: "Display Only Channel" },
        subscriberCountText: { simpleText: "10K subscribers" },
        thumbnail: {
          thumbnails: [{ url: "//yt3.ggpht.com/compactdisp=s88", width: 88, height: 88 }],
        },
      },
    });
    const compactDispCh = mapSearchResultNode(rawCompactNoTitle, "http://127.0.0.1:8787");
    if (!compactDispCh || compactDispCh.type !== "channel") throw new Error("expected channel");
    expect(compactDispCh.author).toBe("Display Only Channel");

    const rawGridShow = Parser.parseItem({
      gridShowRenderer: {
        title: { simpleText: "Original Series" },
        navigationEndpoint: {
          browseEndpoint: { browseId: "VLPLshowPlaylist12345" },
        },
        thumbnailRenderer: {
          showCustomThumbnailRenderer: {
            thumbnail: {
              thumbnails: [{ url: "https://i.ytimg.com/vi/showthumb/hqdefault.jpg", width: 480, height: 360 }],
            },
          },
        },
        thumbnailOverlays: [
          {
            thumbnailOverlayBottomPanelRenderer: {
              text: { simpleText: "24 episodes" },
            },
          },
        ],
        shortBylineText: {
          runs: [{ text: "Studio Channel", navigationEndpoint: { browseEndpoint: { browseId: "UCstudio0000000000000001" } } }],
        },
      },
    });
    const show = mapSearchResultNode(rawGridShow, "http://127.0.0.1:8787");
    if (!show || show.type !== "playlist") throw new Error("expected playlist");
    expect(show.playlistId).toBe("PLshowPlaylist12345");
    expect(show.title).toBe("Original Series");
    expect(show.author).toBe("Studio Channel");
    expect(show.authorId).toBe("UCstudio0000000000000001");
    expect(show.videoCount).toBe(24);
    expect(show.playlistThumbnail).toContain("/ggpht/vi/showthumb/hqdefault.jpg");

    const rawGridShowUrlOnly = Parser.parseItem({
      gridShowRenderer: {
        title: { simpleText: "URL-Only Show" },
        navigationEndpoint: {
          commandMetadata: {
            webCommandMetadata: {
              url: "/show/VLPLurlOnlyShow99",
              webPageType: "WEB_PAGE_TYPE_BROWSE",
            },
          },
          browseEndpoint: { browseId: "FEshow_opaque" },
        },
        longBylineText: {
          runs: [
            {
              text: "Long Byline Network",
              navigationEndpoint: { browseEndpoint: { browseId: "UCnetwork00000000000001" } },
            },
          ],
        },
      },
    });
    const showUrlOnly = mapSearchResultNode(rawGridShowUrlOnly, "http://127.0.0.1:8787");
    if (!showUrlOnly || showUrlOnly.type !== "playlist") throw new Error("expected playlist");
    expect(showUrlOnly.playlistId).toBe("PLurlOnlyShow99");
    expect(showUrlOnly.author).toBe("Long Byline Network");
    expect(showUrlOnly.authorId).toBe("UCnetwork00000000000001");

    const rawMovieNoDuration = Parser.parseItem({
      movieRenderer: {
        videoId: "movieNoDur1",
        title: { simpleText: "Classic Film" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/movieNoDur1/hqdefault.jpg", width: 480, height: 360 }] },
        thumbnailOverlays: [],
        longBylineText: { runs: [{ text: "YouTube Movies" }] },
      },
    });
    const movie = mapSearchResultNode(rawMovieNoDuration, "http://127.0.0.1:8787");
    if (!movie || movie.type !== "video") throw new Error("expected video");
    expect(movie.videoId).toBe("movieNoDur1");
    expect(Number.isFinite(movie.lengthSeconds)).toBe(true);
    expect(movie.lengthSeconds).toBe(0);
    expect(JSON.parse(JSON.stringify(movie)).lengthSeconds).toBe(0);
  });

  test("handles collaborator bylines, 3rd-row upcoming schedules, US numeric dates, day-first Premiered dates, and count-like bios", () => {
    // Collaborator multi-part byline [Creator, Partner] + [102K views, 3d ago]
    const collabCard = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "collabVid01",
      metadata: {
        title: { text: "Collab Episode" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "Creator", endpoint: { payload: { browseId: "UCcollab0000000000000001" } } } },
                { text: { text: "Partner" } },
              ],
            },
            {
              metadata_parts: [
                { text: { text: "102K views" } },
                { text: { text: "3d ago" } },
              ],
            },
          ],
        },
      },
    };
    const mappedCollab = mapSearchResultNode(collabCard, "http://127.0.0.1:8787");
    if (!mappedCollab || mappedCollab.type !== "video") throw new Error("expected video");
    expect(mappedCollab.author).toBe("Creator, Partner");
    expect(mappedCollab.authorId).toBe("UCcollab0000000000000001");
    expect(mappedCollab.viewCount).toBe(102_000);
    expect(mappedCollab.publishedText).toBe("3d ago");
    expect(mappedCollab.description).toBe("");

    // UPCOMING card with schedule on a 3rd row
    const thirdRowSchedule = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "schedRow301",
      metadata: {
        title: { text: "Keynote Stream" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Keynote Channel" } }] },
            { metadata_parts: [{ text: { text: "450 waiting" } }] },
            { metadata_parts: [{ text: { text: "Premieres Dec 5, 2026, 3:00 PM" } }] },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedRow3 = mapSearchResultNode(thirdRowSchedule, "http://127.0.0.1:8787");
    if (!mappedRow3 || mappedRow3.type !== "video") throw new Error("expected video");
    const dec5Utc = Math.floor(Date.UTC(2026, 11, 5, 15, 0, 0) / 1000);
    expect(mappedRow3.isUpcoming).toBe(true);
    expect(mappedRow3.premiereTimestamp).toBe(dec5Utc);
    expect(mappedRow3.description).toBe("");

    // US-formatted numeric schedule "Scheduled for 12/5/2026" -> Dec 5, 2026 (not May 12)
    expect(parseScheduledTimeToUnixSec("Scheduled for 12/5/2026")).toBe(
      Math.floor(Date.UTC(2026, 11, 5, 0, 0, 0) / 1000),
    );

    // Day-first Premiered date "Premiered 15 Aug 2025"
    const dayFirstCard = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "dayFirst001",
      metadata: {
        title: { text: "Retro Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Archive Channel" } }] },
            {
              metadata_parts: [
                { text: { text: "8K views" } },
                { text: { text: "Premiered 15 Aug 2025" } },
              ],
            },
          ],
        },
      },
    };
    const mappedDayFirst = mapSearchResultNode(dayFirstCard, "http://127.0.0.1:8787");
    if (!mappedDayFirst || mappedDayFirst.type !== "video") throw new Error("expected video");
    expect(mappedDayFirst.publishedText).toBe("Premiered 15 Aug 2025");
    expect(mappedDayFirst.published).toBe(Math.floor(Date.parse("15 Aug 2025") / 1000));

    // Channel whose bio is literally "200 videos" must stay description, not videoCount
    const exactCountBioChannel = {
      type: "LockupView",
      content_type: "CHANNEL",
      content_id: "UCbioCount00000000000001",
      metadata: {
        title: { text: "Minimalist" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "@creator" } },
                { text: { text: "45K subscribers" } },
              ],
            },
            {
              metadata_parts: [{ text: { text: "200 videos" } }],
            },
          ],
        },
      },
    };
    const mappedBioCh = mapSearchResultNode(exactCountBioChannel, "http://127.0.0.1:8787");
    if (!mappedBioCh || mappedBioCh.type !== "channel") throw new Error("expected channel");
    expect(mappedBioCh.videoCount).toBe(0);
    expect(mappedBioCh.description).toBe("200 videos");
  });

  test("recovers overlay-less ShortsLockupView, enriches ReelItem, and prefers richer duplicate cards in both orders", () => {
    // 1. Raw GridShelfView with ShortsLockupView lacking overlayMetadata
    const rawOverlaylessShelf = Parser.parseItem({
      gridShelfViewModel: {
        contents: [
          {
            shortsLockupViewModel: {
              entityId: "shorts-shelf-item-noOverlay01",
              accessibilityText: "Cat jump over box, 1.2M views - play Short",
              onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: "noOverlay01" } } },
            },
          },
        ],
      },
    });
    // Normal search (default flattenShortsShelves=false) skips Shorts shelves so normal queries aren't flooded
    expect(mapSearchResultsList([rawOverlaylessShelf], "http://127.0.0.1:8787")).toEqual([]);

    const shelfMapped = mapSearchResultsList(
      [rawOverlaylessShelf],
      "http://127.0.0.1:8787",
      undefined,
      { flattenShortsShelves: true },
    );
    expect(shelfMapped.length).toBe(1);
    const shortCard = shelfMapped[0]!;
    if (shortCard.type !== "video") throw new Error("expected video");
    expect(shortCard.videoId).toBe("noOverlay01");
    expect(shortCard.title).toBe("Cat jump over box");
    expect(shortCard.viewCount).toBe(1_200_000);
    expect(shortCard.published).toBe(0);

    // 2. Same ID in shelf (sparse) and standalone Video (rich): richer card wins in BOTH orders, preserving slot
    const fullVideo = {
      type: "Video",
      id: "noOverlay01",
      title: { text: "Cat jump over box (Full)" },
      author: { name: "Cat Channel", id: "UCcat0000000000000000001" },
      duration: { seconds: 42 },
      view_count: { text: "1.2M views" },
      published: { text: "2 days ago" },
    };
    const shelfFirst = mapSearchResultsList(
      [rawOverlaylessShelf, fullVideo],
      "http://127.0.0.1:8787",
      undefined,
      { flattenShortsShelves: true },
    );
    expect(shelfFirst.length).toBe(1);
    expect(shelfFirst[0]!.type === "video" && shelfFirst[0]!.author).toBe("Cat Channel");
    expect(shelfFirst[0]!.type === "video" && shelfFirst[0]!.lengthSeconds).toBe(42);

    const videoFirst = mapSearchResultsList(
      [fullVideo, rawOverlaylessShelf],
      "http://127.0.0.1:8787",
      undefined,
      { flattenShortsShelves: true },
    );
    expect(videoFirst.length).toBe(1);
    expect(videoFirst[0]!.type === "video" && videoFirst[0]!.author).toBe("Cat Channel");
    expect(videoFirst[0]!.type === "video" && videoFirst[0]!.lengthSeconds).toBe(42);

    // 3. Raw ReelItem with reelPlayerHeaderRenderer + accessibility duration
    const rawReelItem = Parser.parseItem({
      reelItemRenderer: {
        videoId: "reelVid0001",
        headline: { simpleText: "Quick Tip" },
        viewCountText: { simpleText: "88K views" },
        accessibility: { accessibilityData: { label: "Quick Tip - 36 seconds - play video" } },
        navigationEndpoint: {
          reelWatchEndpoint: {
            videoId: "reelVid0001",
            overlay: {
              reelPlayerOverlayRenderer: {
                reelPlayerHeaderSupportedRenderers: {
                  reelPlayerHeaderRenderer: {
                    channelTitleText: { simpleText: "Reel Creator" },
                    channelNavigationEndpoint: {
                      browseEndpoint: { browseId: "UCreel000000000000000001" },
                    },
                    timestampText: { simpleText: "3 days ago" },
                  },
                },
              },
            },
          },
        },
      },
    });
    const reelMapped = mapSearchResultNode(rawReelItem, "http://127.0.0.1:8787");
    if (!reelMapped || reelMapped.type !== "video") throw new Error("expected video");
    expect(reelMapped.videoId).toBe("reelVid0001");
    expect(reelMapped.author).toBe("Reel Creator");
    expect(reelMapped.authorId).toBe("UCreel000000000000000001");
    expect(reelMapped.publishedText).toBe("3 days ago");
    expect(reelMapped.published).toBeGreaterThan(0);
    expect(reelMapped.lengthSeconds).toBe(36);
    expect(reelMapped.viewCount).toBe(88_000);
  });
});
