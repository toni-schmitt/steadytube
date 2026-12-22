import { describe, expect, test } from "bun:test";
import { Parser } from "youtubei.js";
// Importing client registers the ChannelAwareLockupView runtime parser with youtubei.js
import "../src/innertube/client.ts";
import { mapSearchResultNode, mapYoutubeiPlaylistCard, mapYoutubeiVideoNode } from "../src/innertube/mappers.ts";

describe("LockupView mapping", () => {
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
    const ageSec = Math.floor(Date.now() / 1000) - mappedCh!.published;
    expect(ageSec).toBeGreaterThanOrEqual(86400);
    expect(ageSec).toBeLessThan(86400 + 60);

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
    expect(mapped!.authorThumbnails[1]!.url).toContain("http://127.0.0.1:8787/ggpht/Y6jut5A-test=s88");
    expect(mapped!.authorThumbnails[2]!.url).toContain("http://127.0.0.1:8787/ggpht/Y6jut5A-test=s176");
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

  test("parses and maps raw YouTube LockupView(PLAYLIST) with creator, thumbnail and video count", () => {
    const parsed = Parser.parseItem({
      lockupViewModel: {
        contentId: "PLlockup000000000001",
        contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST",
        contentImage: {
          collectionThumbnailViewModel: {
            primaryThumbnail: {
              thumbnailViewModel: {
                image: {
                  sources: [{ url: "https://i.ytimg.com/vi/first000001/hqdefault.jpg", width: 480, height: 270 }],
                },
                overlays: [
                  {
                    thumbnailOverlayBadgeViewModel: {
                      thumbnailBadges: [{ thumbnailBadgeViewModel: { text: "12 videos" } }],
                    },
                  },
                ],
              },
            },
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            title: { content: "Lockup Playlist" },
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [
                  {
                    metadataParts: [
                      {
                        text: {
                          content: "Playlist Creator",
                          commandRuns: [
                            {
                              startIndex: 0,
                              length: 16,
                              onTap: { innertubeCommand: { browseEndpoint: { browseId: "UCplaylistcreator0000001" } } },
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    const mapped = mapSearchResultNode(parsed, "http://127.0.0.1:8787");
    expect(mapped).toEqual({
      type: "playlist",
      title: "Lockup Playlist",
      playlistId: "PLlockup000000000001",
      playlistThumbnail: "http://127.0.0.1:8787/ggpht/vi/first000001/hqdefault.jpg",
      author: "Playlist Creator",
      authorId: "UCplaylistcreator0000001",
      authorUrl: "/channel/UCplaylistcreator0000001",
      authorVerified: false,
      videoCount: 12,
      videos: [],
    });
  });
});

describe("LockupView playlist authors", () => {
  const origin = "http://127.0.0.1:8787";
  const channel = { author: "Channel", authorId: "UCchannel000000000000001" };
  const creatorId = "UCplaylistcreator0000001";

  function part(content: string, browseId?: string) {
    const onTap = { innertubeCommand: { browseEndpoint: { browseId } } };
    return { text: { content, commandRuns: browseId ? [{ startIndex: 0, length: content.length, onTap }] : [] } };
  }

  function lockup(type: string, ...rows: unknown[][]) {
    return Parser.parseItem({
      lockupViewModel: {
        contentId: "PLcollection",
        contentType: `LOCKUP_CONTENT_TYPE_${type}`,
        metadata: {
          lockupMetadataViewModel: {
            title: { content: "Collection" },
            metadata: {
              contentMetadataViewModel: { metadataRows: rows.map((metadataParts) => ({ metadataParts })) },
            },
          },
        },
      },
    });
  }

  test.each([
    [
      "a linked type label",
      lockup("PLAYLIST", [part("プレイリスト", channel.authorId)], [part("再生リストの全体を見る", "VLPLcollection")]),
    ],
    ["a podcast action", lockup("PODCAST", [part("View full podcast", "VLPLcollection")])],
    ["a podcast update", lockup("PODCAST", [part("Heute aktualisiert")], [part("Podcast aufrufen", "VLPLcollection")])],
    ["an episode preview", lockup("SHOW", [part("First episode")], [part("View full playlist", "VLPLcollection")])],
  ])("uses the channel when the card starts with %s", (_, card) => {
    expect(mapYoutubeiPlaylistCard(card, origin, channel)).toMatchObject({
      ...channel, authorUrl: `/channel/${channel.authorId}`,
    });
  });

  test("a playlist action without a channel supplies neither a creator nor a channel link", () => {
    const card = lockup("PODCAST", [part("Podcast aufrufen", "VLPLcollection")]);
    expect(mapSearchResultNode(card, origin)).toMatchObject({ author: "", authorId: "", authorUrl: "" });
  });

  test("keeps a linked creator ahead of a type label pointing at the same channel", () => {
    const card = lockup(
      "PLAYLIST",
      [part("Creator", creatorId), part("Playlist", creatorId)],
      [part("View full playlist", "VLPLcollection")],
    );
    expect(mapYoutubeiPlaylistCard(card, origin, channel)).toMatchObject({
      author: "Creator", authorId: creatorId, authorUrl: `/channel/${creatorId}`,
    });
  });

  test("prefers an avatar stack's creator and channel over a type label", () => {
    const onTap = { innertubeCommand: { browseEndpoint: { browseId: creatorId } } };
    const avatarStackViewModel = {
      text: { content: "Creator" },
      rendererContext: { commandContext: { onTap } },
    };
    const card = lockup("PLAYLIST", [part("Playlist", channel.authorId), { avatarStack: { avatarStackViewModel } }]);
    expect(mapYoutubeiPlaylistCard(card, origin, channel)).toMatchObject({
      author: "Creator", authorId: creatorId, authorUrl: `/channel/${creatorId}`,
    });
  });

  test("keeps a text-only show byline without borrowing a different channel's link", () => {
    const card = lockup("SHOW", [part("Studio 42")], [part("Show description")]);
    const expected = { author: "Studio 42", authorId: "", authorUrl: "" };
    expect(mapSearchResultNode(card, origin)).toMatchObject(expected);
    expect(mapYoutubeiPlaylistCard(card, origin, channel)).toMatchObject(expected);
  });
});
