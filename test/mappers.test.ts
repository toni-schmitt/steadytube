import { describe, expect, test } from "bun:test";
import { Parser, YT, YTNodes } from "youtubei.js";
// Importing client registers the ChannelAwareLockupView runtime parser with youtubei.js
import "../src/innertube/client.ts";
import {
  descriptionToHtml,
  formatCompactCount,
  mapChannelHeaderAndMeta,
  mapCommentThreadToInvidious,
  mapSearchResultNode,
  mapSearchResultsList,
  mapYoutubeiVideoNode,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  parseDurationTextToSeconds,
  parseRelativeTimeToUnixSec,
  parseUploadDateToUnixSec,
} from "../src/innertube/mappers.ts";

describe("Invidious mappers for FreeTube 0.26.0 schema", () => {
  test("normalizeAuthorThumbnails always provides at least 4 entries for FreeTube index accesses [0..3]", () => {
    const fromEmpty = normalizeAuthorThumbnails([], "http://127.0.0.1:8787");
    expect(fromEmpty.length).toBeGreaterThanOrEqual(4);
    expect(fromEmpty[3]!.url).toContain("http://127.0.0.1:8787/ggpht/");

    const fromOne = normalizeAuthorThumbnails(
      [{ url: "https://yt3.ggpht.com/abc=s88-c-k", width: 88, height: 88 }],
      "http://127.0.0.1:8787",
    );
    expect(fromOne.map((t) => t.width)).toEqual([48, 76, 88, 176]);
    expect(fromOne[2]!.url).toBe("http://127.0.0.1:8787/ggpht/abc=s88-c-k");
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
          is_pinned: true,
          author_is_channel_owner: false,
          is_hearted: true,
        },
      },
      "http://127.0.0.1:8787",
      { replyCount: 3, continuation: "reply_tok_1" },
    );

    expect(mapped).not.toBeNull();
    expect(mapped!.authorThumbnail).toContain("http://127.0.0.1:8787/ggpht/avatar");
    expect(mapped!.authorThumbnails.length).toBeGreaterThanOrEqual(4);
    expect(mapped!.likeCount).toBe(1200);
    expect(mapped!.isPinned).toBe(true);
    expect(mapped!.creatorHeart).toBeDefined();
    expect(mapped!.replies).toEqual({ replyCount: 3, continuation: "reply_tok_1" });
  });

  test("mapCommentThreadToInvidious fills the creator heart of a hearted CommentView", () => {
    const heartedComment = (heartActiveTooltip: string) => {
      const comment = new YTNodes.CommentView({ commentId: "UgzHearted" });
      comment.applyMutations(
        {
          properties: { content: { content: "Loved it" }, publishedTime: "1 day ago" },
          author: { displayName: "@viewer", channelId: "UCviewer0000000000000001" },
          toolbar: { creatorThumbnailUrl: "https://yt3.ggpht.com/creator=s48-c-k", heartActiveTooltip },
        },
        { heartState: "TOOLBAR_HEART_STATE_HEARTED" },
      );
      return mapCommentThreadToInvidious({ comment }, "http://127.0.0.1:8787");
    };

    expect(heartedComment("❤ by @creator")!.creatorHeart).toEqual({
      creatorThumbnail: "http://127.0.0.1:8787/ggpht/creator=s48-c-k",
      creatorName: "@creator",
    });
    expect(heartedComment("❤ von @creator")!.creatorHeart!.creatorName).toBe("");
  });

  test("mapChannelHeaderAndMeta reads the verified flag, regions and tags of a C4TabbedHeader channel", () => {
    const c4Channel = (badgeStyle: string) => new YT.Channel(undefined as any, {
      data: {
        header: {
          c4TabbedHeaderRenderer: {
            channelId: "UCc4header00000000000001",
            title: "C4 Creator",
            navigationEndpoint: { browseEndpoint: { browseId: "UCc4header00000000000001" } },
            avatar: { thumbnails: [{ url: "https://yt3.ggpht.com/c4=s88", width: 88, height: 88 }] },
            badges: [
              {
                metadataBadgeRenderer: {
                  icon: { iconType: "CHECK_CIRCLE_THICK" },
                  style: badgeStyle,
                  tooltip: "Verified",
                },
              },
            ],
          },
        },
        metadata: {
          channelMetadataRenderer: {
            title: "C4 Creator",
            externalId: "UCc4header00000000000001",
            keywords: 'music "live sessions"',
            availableCountryCodes: ["DE", "US"],
          },
        },
        microformat: {
          microformatDataRenderer: {
            title: "C4 Creator",
            tags: ["music", "live sessions"],
            availableCountries: ["DE", "US"],
          },
        },
      },
    } as any);

    const origin = "http://127.0.0.1:8787";
    const mapped = mapChannelHeaderAndMeta(c4Channel("BADGE_STYLE_TYPE_VERIFIED"), "UCfallback", origin);
    expect(mapped.author).toBe("C4 Creator");
    expect(mapped.authorId).toBe("UCc4header00000000000001");
    expect(mapped.authorVerified).toBe(true);
    expect(mapped.allowedRegions).toEqual(["DE", "US"]);
    expect(mapped.tags).toEqual(["music", "live sessions"]);
    const artist = mapChannelHeaderAndMeta(c4Channel("BADGE_STYLE_TYPE_VERIFIED_ARTIST"), "UCfallback", origin);
    expect(artist.authorVerified).toBe(true);
  });

  test("mapChannelHeaderAndMeta reads the verified badge from a PageHeader title", () => {
    const pageHeaderChannel = (badgeIcon?: string) =>
      new YT.Channel(undefined as any, {
        data: {
          header: {
            pageHeaderRenderer: {
              pageTitle: "Page Creator",
              content: {
                pageHeaderViewModel: {
                  title: {
                    dynamicTextViewModel: {
                      text: {
                        content: "Page Creator",
                        attachmentRuns: badgeIcon
                          ? [
                              {
                                startIndex: 12,
                                length: 0,
                                element: {
                                  type: {
                                    imageType: {
                                      image: {
                                        sources: [{ clientResource: { imageName: badgeIcon } }],
                                      },
                                    },
                                  },
                                },
                              },
                            ]
                          : [],
                      },
                    },
                  },
                },
              },
            },
          },
          metadata: {
            channelMetadataRenderer: { title: "Page Creator", externalId: "UCpageheader000000000001" },
          },
        },
      } as any);

    const origin = "http://127.0.0.1:8787";
    expect(mapChannelHeaderAndMeta(pageHeaderChannel("CHECK_CIRCLE_FILLED"), "UCfallback", origin).authorVerified).toBe(true);
    // Official artist channels carry this icon in place of the check mark.
    expect(mapChannelHeaderAndMeta(pageHeaderChannel("AUDIO_BADGE"), "UCfallback", origin).authorVerified).toBe(true);
    const unverified = mapChannelHeaderAndMeta(pageHeaderChannel(), "UCfallback", origin);
    expect(unverified.authorVerified).toBe(false);
    expect(unverified.allowedRegions).toEqual([]);
    expect(unverified.tags).toEqual([]);
  });

  test.each([
    ["46.9M1.7K", 5, "YTICON_OUTLINE_VIDEO_S24", 46_900_000],
    ["12345", 3, "YTICON_OUTLINE_VIDEO_S24", 123],
    ["12345", 3, "CHECK_CIRCLE_FILLED", 0],
  ])("reads the subscriber count in %s with an icon at offset %i (%s)", (content, startIndex, icon, expected) => {
    const source = { customImageSource: { youtubeIconSource: { clientResource: { icon } } } };
    const text = {
      content,
      attachmentRuns: [{
        startIndex,
        length: 0,
        element: { type: { imageType: { image: { sources: [source] } } } },
      }],
    };
    const header = new YTNodes.PageHeader({
      content: {
        pageHeaderViewModel: {
          metadata: {
            contentMetadataViewModel: {
              metadataRows: [{ metadataParts: [{ text: { content: "@subscribers-42" } }, { text }] }],
            },
          },
        },
      },
    });

    expect(mapChannelHeaderAndMeta({ header }, "UCfallback", "http://127.0.0.1:8787").subCount).toBe(expected);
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

  test("formatCompactCount abbreviates counts the way YouTube prints them", () => {
    expect(formatCompactCount(0)).toBe("");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(1_500)).toBe("1.5K");
    expect(formatCompactCount(1_960)).toBe("2K");
    expect(formatCompactCount(12_300)).toBe("12.3K");
    expect(formatCompactCount(1_000_000)).toBe("1M");
    expect(formatCompactCount(1_230_000)).toBe("1.23M");
    expect(formatCompactCount(2_500_000_000)).toBe("2.5B");
  });

  test("parseUploadDateToUnixSec prefers the timestamp and reads YYYYMMDD dates as UTC midnight", () => {
    expect(parseUploadDateToUnixSec("20240115")).toBe(Date.UTC(2024, 0, 15) / 1000);
    expect(parseUploadDateToUnixSec("20240115", 1_700_000_000)).toBe(1_700_000_000);
    expect(parseUploadDateToUnixSec(undefined, 1_700_000_000_999)).toBe(1_700_000_000);
  });

  test("parseRelativeTimeToUnixSec dates a prefixed 'yesterday' one day back", () => {
    const fixedNow = 1_700_000_000_000;
    expect(parseRelativeTimeToUnixSec("Streamed yesterday", fixedNow)).toBe(1_700_000_000 - 86400);
  });

  test("descriptionToHtml leaves trailing punctuation outside links", () => {
    const link = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    expect(descriptionToHtml("See https://a.example/x. Or (https://b.example/y), and https://c.example/Foo_(bar)")).toBe(
      `See ${link("https://a.example/x")}. Or (${link("https://b.example/y")}), and ${link("https://c.example/Foo_(bar)")}`,
    );
  });

  test("undated video cards get published 0, so a dated duplicate replaces them in search results", () => {
    const origin = "http://127.0.0.1:8787";
    const videoRenderer = (publishedTimeText?: string) =>
      Parser.parseItem({
        videoRenderer: {
          videoId: "undated0001",
          title: { runs: [{ text: "Clip" }] },
          ...(publishedTimeText ? { publishedTimeText: { simpleText: publishedTimeText } } : {}),
        },
      });
    const undated = mapSearchResultNode(videoRenderer(), origin);
    if (!undated || undated.type !== "video") throw new Error("expected video");
    expect(undated.published).toBe(0);

    const undatedLockup = mapYoutubeiVideoNode(
      {
        type: "LockupView",
        content_type: "VIDEO",
        content_id: "undated0002",
        metadata: { title: { text: "Clip" }, metadata: { metadata_rows: [] } },
      },
      origin,
    );
    expect(undatedLockup!.published).toBe(0);

    const [kept] = mapSearchResultsList([videoRenderer(), videoRenderer("2 days ago")], origin);
    if (!kept || kept.type !== "video") throw new Error("expected video");
    expect(kept.publishedText).toBe("2 days ago");
  });

  test("legacy video cards are live only with a LIVE badge or overlay", () => {
    const origin = "http://127.0.0.1:8787";
    const title = { runs: [{ text: "Clip" }] };
    const plain = Parser.parseItem({ videoRenderer: { videoId: "plainvid001", title, thumbnailOverlays: [] } });
    const gridLive = Parser.parseItem({
      gridVideoRenderer: {
        videoId: "gridlive001",
        title,
        thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: "LIVE", text: { simpleText: "LIVE" } } }],
      },
    });
    expect(mapYoutubeiVideoNode(plain, origin)!.liveNow).toBe(false);
    expect(mapYoutubeiVideoNode(gridLive, origin)!.liveNow).toBe(true);
  });

  test("legacy video cards without a byline take the fallback author, not youtubei.js's N/A placeholder", () => {
    const fallback = { author: "Channel Owner", authorId: "UCowner00000000000000001" };
    const video = Parser.parseItem({ videoRenderer: { videoId: "nobyline001", title: { runs: [{ text: "Clip" }] } } });
    expect(mapYoutubeiVideoNode(video, "http://127.0.0.1:8787", fallback)!.author).toBe("Channel Owner");
    // PlaylistPanelVideo keeps its byline as a plain string, with the same placeholder.
    const panelVideo = Parser.parseItem({
      playlistPanelVideoRenderer: { videoId: "nobyline002", title: { runs: [{ text: "Clip" }] } },
    });
    expect(mapYoutubeiVideoNode(panelVideo, "http://127.0.0.1:8787", fallback)!.author).toBe("Channel Owner");
  });

  test("maps legacy Playlist, CompactPlaylist and GridPlaylist cards with their video count and previews", () => {
    const origin = "http://127.0.0.1:8787";
    const playlist = mapSearchResultNode(
      Parser.parseItem({
        playlistRenderer: {
          playlistId: "PLlegacy000000000001",
          title: { simpleText: "Legacy Playlist" },
          videoCountShortText: { simpleText: "12" },
          thumbnails: [{ thumbnails: [{ url: "https://i.ytimg.com/vi/child000001/hqdefault.jpg" }] }],
          videos: [
            {
              childVideoRenderer: {
                videoId: "child000001",
                title: { simpleText: "First Child" },
                lengthText: { simpleText: "1:05" },
              },
            },
          ],
        },
      }),
      origin,
    );
    if (!playlist || playlist.type !== "playlist") throw new Error("expected playlist");
    expect(playlist.playlistId).toBe("PLlegacy000000000001");
    expect(playlist.videoCount).toBe(12);
    expect(playlist.videos).toEqual([
      expect.objectContaining({ title: "First Child", videoId: "child000001", lengthSeconds: 65 }),
    ]);

    const compact = mapSearchResultNode(
      Parser.parseItem({
        compactPlaylistRenderer: {
          playlistId: "PLcompact00000000001",
          title: { simpleText: "Compact Playlist" },
          thumbnailText: { runs: [{ text: "34" }, { text: " videos" }] },
          thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/x/hqdefault.jpg" }] },
        },
      }),
      origin,
    );
    if (!compact || compact.type !== "playlist") throw new Error("expected playlist");
    expect(compact.videoCount).toBe(34);

    const grid = mapSearchResultNode(
      Parser.parseItem({
        gridPlaylistRenderer: {
          playlistId: "PLgrid00000000000001",
          title: { simpleText: "Grid Playlist" },
          videoCountShortText: { simpleText: "7" },
          thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/x/hqdefault.jpg" }] },
        },
      }),
      origin,
    );
    if (!grid || grid.type !== "playlist") throw new Error("expected playlist");
    expect(grid.videoCount).toBe(7);
  });

  test("watch-next playlists and mixes are not mapped as video cards", () => {
    const thumbnail = { thumbnails: [{ url: "https://i.ytimg.com/vi/x/hqdefault.jpg" }] };
    const compactPlaylist = Parser.parseItem({
      compactPlaylistRenderer: { playlistId: "PLwatchnext000000001", title: { simpleText: "Playlist" }, thumbnail },
    });
    const compactMix = Parser.parseItem({
      compactRadioRenderer: { playlistId: "RDwatchnext000000001", title: { simpleText: "Mix" }, thumbnail },
    });
    expect(mapYoutubeiVideoNode(compactPlaylist, "http://127.0.0.1:8787")).toBeNull();
    expect(mapYoutubeiVideoNode(compactMix, "http://127.0.0.1:8787")).toBeNull();
    const gridMix = Parser.parseItem({
      gridRadioRenderer: { playlistId: "RDgridmix00000000001", title: { simpleText: "Mix" }, thumbnail },
    });
    expect(mapYoutubeiVideoNode(gridMix, "http://127.0.0.1:8787")).toBeNull();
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
    expect(gridCh.authorThumbnails[2]!.url).toContain("/ggpht/gridchan=s88");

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
    expect(compactCh.authorThumbnails[2]!.url).toContain("/ggpht/compactchan=s88");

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

  test("ShortsLockupView reads spoken views when the channel overlay only supplies a title", () => {
    const title = "Participate in Blender Fundraiser for 2027";
    const node = Parser.parseItem({
      shortsLockupViewModel: {
        entityId: "shorts-shelf-item-ljj8nhLYt6A",
        overlayMetadata: { primaryText: { content: title } },
        accessibilityText: `${title}, 15 thousand views - play Short`,
      },
    });
    expect(mapYoutubeiVideoNode(node, "http://127.0.0.1:8787")).toMatchObject({
      title,
      viewCount: 15_000,
      viewCountText: "15 thousand views",
      published: 0,
      publishedText: "",
    });
  });

  test.each([
    ["9.9 thousand views", 9_900],
    ["1.4 million views", 1_400_000],
    ["2 billion views", 2_000_000_000],
    ["3 trillion views", 3_000_000_000_000],
    ["1,2M views", 1_200_000],
    ["45,678 views", 45_678],
    ["1 view", 1],
    ["No views", 0],
  ])("ShortsLockupView separates %s from the search title and age", (viewCountText, viewCount) => {
    const title = "Blender 4.5, 2027";
    const card = mapSearchResultNode({
      type: "ShortsLockupView",
      entity_id: "shorts-shelf-item-searchShort",
      accessibility_text: `${title}, ${viewCountText}, 1 month ago - play Short`,
    }, "http://127.0.0.1:8787");
    expect(card).toMatchObject({ title, viewCountText, viewCount, published: 0, publishedText: "" });
  });

  test("ShortsLockupView keeps the exact overlay count when recovering the title", () => {
    const card = mapYoutubeiVideoNode({
      type: "ShortsLockupView",
      entity_id: "shorts-shelf-item-overlayOnly",
      overlay_metadata: { secondary_text: { text: "15,123 views" } },
      accessibility_text: "Demo, part 2, 15 thousand views - play Short",
    }, "http://127.0.0.1:8787");
    expect(card).toMatchObject({ title: "Demo, part 2", viewCount: 15_123, viewCountText: "15,123 views" });
  });

  test("ShortsLockupView ignores views that belong to the overlay title", () => {
    const title = "My first Short, 1 million views";
    const node = {
      type: "ShortsLockupView",
      entity_id: "shorts-shelf-item-viewInTitle",
      overlay_metadata: { primary_text: { text: title } },
    };
    const map = (suffix: string) => mapYoutubeiVideoNode({
      ...node, accessibility_text: `${title}${suffix} - play Short`,
    }, "http://127.0.0.1:8787");
    expect(map("")).toMatchObject({ title, viewCount: 0, viewCountText: "" });
    expect(map(", 2 days ago")).toMatchObject({ title, viewCount: 0, viewCountText: "" });
    expect(map(", 123 views")).toMatchObject({ title, viewCount: 123, viewCountText: "123 views" });
  });

  test.each([
    "One video, 1 million views, what next?",
    "Part 1, 2027, views",
    "Part 1, 2027, thousand views",
  ])("ShortsLockupView keeps the full title without a valid count suffix in '%s'", (title) => {
    const card = mapYoutubeiVideoNode({
      type: "ShortsLockupView",
      entity_id: "shorts-shelf-item-titleOnly01",
      accessibility_text: `${title} - play Short`,
    }, "http://127.0.0.1:8787");
    expect(card).toMatchObject({ title, viewCount: 0, viewCountText: "" });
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
