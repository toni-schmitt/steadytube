import { describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { CommentRoutes } from "../src/routes/browse-comments.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES, makeBrowseInnertube } from "./helpers/app.ts";
import { makeCommentClient, type RawPage } from "./helpers/comments.ts";

const origin = "http://127.0.0.1:8787";
const videoId = "dQw4w9WgXcQ";

function makeCommentRoutes(client: object, replyCountTimeoutMs?: number) {
  const innertube = { getClient: async () => client };
  return new CommentRoutes(innertube as unknown as AnonymousInnertubeProvider, noopLogger, replyCountTimeoutMs);
}

async function getCommentsJson(routes: CommentRoutes, query = ""): Promise<any> {
  const res = await routes.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}${query}`), origin);
  expect(res.status).toBe(200);
  return res.json();
}

function continuationQuery(token: string): string {
  return `?continuation=${encodeURIComponent(token)}`;
}

function commentIds(page: any): string[] {
  return page.comments.map((c: any) => c.commentId);
}

describe("comment pages", () => {
  test("a comment continuation token returns the next page for the video it was issued for and an empty list for another video", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-comment-token-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: makeBrowseInnertube().innertube,
      });

      const cPage1 = (await (
        await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ"))
      ).json()) as any;
      expect(cPage1.videoId).toBe("dQw4w9WgXcQ");
      expect(typeof cPage1.continuation).toBe("string");
      const crossVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/abc123XYZ99?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(crossVidComments.comments).toEqual([]);
      const sameVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(sameVidComments.comments[0].commentId).toBe("c_page2");
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("comments for an invalid video ID get 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-comment-bad-id-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: makeBrowseInnertube().innertube,
      });

      const badCommentId = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/comments/bad!id"),
      );
      expect(badCommentId.status).toBe(400);
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("comment replies", () => {
  test("a thread with replies carries a reply token that pages through its replies", async () => {
    const { client } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "4", repliesToken: "replies1" }] },
      {
        replies1: { comments: [{ id: "reply1" }, { id: "reply2" }], next: "replies2" },
        replies2: { comments: [{ id: "reply3" }], next: "replies3" },
        replies3: { comments: [{ id: "reply4" }] },
      },
    );
    const routes = makeCommentRoutes(client);

    const page = await getCommentsJson(routes);
    expect(page.comments[0].replies).toEqual({ replyCount: 4, continuation: expect.any(String) });

    const replies = await getCommentsJson(routes, continuationQuery(page.comments[0].replies.continuation));
    expect(commentIds(replies)).toEqual(["reply1", "reply2"]);
    expect(replies.comments[0].content).toBe("Text of reply1");

    const more = await getCommentsJson(routes, continuationQuery(replies.continuation));
    expect(commentIds(more)).toEqual(["reply3"]);

    const last = await getCommentsJson(routes, continuationQuery(more.continuation));
    expect(commentIds(last)).toEqual(["reply4"]);
    expect(last.continuation).toBeNull();
  });

  test("replies to a reply open under that reply, at any depth", async () => {
    const { client } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "6", repliesToken: "replies1" }] },
      {
        replies1: {
          comments: [
            {
              id: "a",
              replies: {
                comments: [{ id: "a.1", replies: { comments: [{ id: "a.1.1" }] } }, { id: "a.2" }],
                next: "repliesA2",
              },
            },
            { id: "b" },
          ],
        },
        repliesA2: { comments: [{ id: "a.3" }] },
      },
    );
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];

    const level1 = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));
    expect(commentIds(level1)).toEqual(["a", "b"]);
    // a.1, a.1.1 and a.2 came along, a.3 is behind "Show more replies".
    expect(level1.comments[0].replies).toEqual({ replyCount: 4, continuation: expect.any(String) });
    expect(level1.comments[1].replies).toBeUndefined();

    const level2 = await getCommentsJson(routes, continuationQuery(level1.comments[0].replies.continuation));
    expect(commentIds(level2)).toEqual(["a.1", "a.2"]);

    const level3 = await getCommentsJson(routes, continuationQuery(level2.comments[0].replies.continuation));
    expect(commentIds(level3)).toEqual(["a.1.1"]);
    expect(level3.continuation).toBeNull();

    const moreLevel2 = await getCommentsJson(routes, continuationQuery(level2.continuation));
    expect(commentIds(moreLevel2)).toEqual(["a.3"]);
  });

  test("a reply that is gone when its replies are opened answers 500 so FreeTube shows the error", async () => {
    const pages = {
      replies1: { comments: [{ id: "a", replies: { comments: [{ id: "a.1" }] } }, { id: "b" }] },
    };
    const { client } = makeCommentClient({ comments: [{ id: "parent", replyCount: "30", repliesToken: "replies1" }] }, pages);
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];
    const replies = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));

    pages.replies1.comments.shift();
    const query = continuationQuery(replies.comments[0].replies.continuation);
    const later = makeCommentRoutes(client);
    const res = await later.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}${query}`), origin);

    expect(res.status).toBe(500);
  });

  test("replies to a reply still open after that reply moved to the next page", async () => {
    const a = { id: "a", replies: { comments: [{ id: "a.1", replies: { comments: [{ id: "a.1.1" }] } }] } };
    const pages: Record<string, RawPage> = {
      replies1: { comments: [a], next: "replies2" },
      replies2: { comments: [{ id: "b" }] },
    };
    const { client } = makeCommentClient({ comments: [{ id: "parent", replyCount: "30", repliesToken: "replies1" }] }, pages);
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];
    const replies = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));

    // YouTube ranks replies by likes, so b can overtake a while the video is open.
    pages.replies1 = { comments: [{ id: "b" }], next: "replies2" };
    pages.replies2 = { comments: [a] };
    const later = makeCommentRoutes(client);
    const underA = await getCommentsJson(later, continuationQuery(replies.comments[0].replies.continuation));
    expect(commentIds(underA)).toEqual(["a.1"]);
    const underA1 = await getCommentsJson(later, continuationQuery(underA.comments[0].replies.continuation));
    expect(commentIds(underA1)).toEqual(["a.1.1"]);
  });

  test("tokens still load after hours and in a restarted daemon", async () => {
    const { client } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "1", repliesToken: "replies1" }], next: "page2" },
      { replies1: { comments: [{ id: "reply1" }] }, page2: { comments: [{ id: "c2" }] } },
    );
    const routes = makeCommentRoutes(client);
    const page = await getCommentsJson(routes);
    try {
      setSystemTime(new Date(Date.now() + 12 * 60 * 60 * 1000));
      for (const laterRoutes of [routes, makeCommentRoutes(client)]) {
        const replies = await getCommentsJson(laterRoutes, continuationQuery(page.comments[0].replies.continuation));
        expect(commentIds(replies)).toEqual(["reply1"]);
        const page2 = await getCommentsJson(laterRoutes, continuationQuery(page.continuation));
        expect(commentIds(page2)).toEqual(["c2"]);
      }
    } finally {
      setSystemTime();
    }
  });

  test("FreeTube's repeated request after an empty reply list gets no comments instead of the video's first page", async () => {
    const { client } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "30", repliesToken: "replies1" }] },
      { replies1: { comments: [] } },
    );
    const routes = makeCommentRoutes(client);
    const page = await getCommentsJson(routes);

    const replies = await getCommentsJson(routes, continuationQuery(page.comments[0].replies.continuation));
    expect(replies).toMatchObject({ comments: [], continuation: null });

    // FreeTube turns the null continuation into an empty one. Its first-page request also sends an
    // empty continuation, but always with sort_by.
    expect(await getCommentsJson(routes, "?continuation=")).toMatchObject({ comments: [], continuation: null });
    expect(commentIds(await getCommentsJson(routes, "?continuation=&sort_by=top"))).toEqual(["parent"]);
  });

  test("a token that is not one of ours gets no comments and asks YouTube for nothing", async () => {
    const { client, requestedTokens } = makeCommentClient({ comments: [] });
    const routes = makeCommentRoutes(client);

    for (const token of ["f9SRnZyUE11F8owJ", "null", `${videoId}~~`, `${videoId}~page~parent~more`]) {
      expect(await getCommentsJson(routes, continuationQuery(token))).toMatchObject({ comments: [], continuation: null });
    }
    expect(requestedTokens).toEqual([]);
  });

  test("a failing reply request answers 500 so FreeTube shows the error and keeps its token", async () => {
    const { client } = makeCommentClient({ comments: [{ id: "parent", replyCount: "1", repliesToken: "replies1" }] });
    const routes = makeCommentRoutes(client);
    const page = await getCommentsJson(routes);

    const query = continuationQuery(page.comments[0].replies.continuation);
    const res = await routes.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}${query}`), origin);

    expect([res.status, await res.json()]).toEqual([500, { error: "Request to /next failed for replies1" }]);
  });
});

describe("reply counts", () => {
  const reply = (id: string) => ({ id });

  test("a small count is the number of replies YouTube has, on every page of comments", async () => {
    // YouTube's count includes replies it does not show.
    const { client } = makeCommentClient(
      {
        comments: [
          { id: "right", replyCount: "2", repliesToken: "replies-right" },
          { id: "too-high", replyCount: "7", repliesToken: "replies-too-high" },
          { id: "too-low", replyCount: "1", repliesToken: "replies-right" },
          { id: "none", replyCount: "1", repliesToken: "replies-none" },
        ],
        next: "page2",
      },
      {
        "replies-right": { comments: [reply("r1"), reply("r2")] },
        "replies-too-high": { comments: [{ id: "h1", replies: { comments: [reply("h1.1")] } }, reply("h2")] },
        "replies-none": { comments: [] },
        page2: { comments: [{ id: "none2", replyCount: "1", repliesToken: "replies-none" }] },
      },
    );
    const routes = makeCommentRoutes(client);

    const page = await getCommentsJson(routes);
    expect(page.comments.map((c: any) => [c.commentId, c.replies?.replyCount])).toEqual([
      ["right", 2],
      ["too-high", 3],
      ["too-low", 2],
      ["none", undefined],
    ]);

    const page2 = await getCommentsJson(routes, continuationQuery(page.continuation));
    expect(page2.comments.map((c: any) => [c.commentId, c.replies])).toEqual([["none2", undefined]]);
  });

  test("a count too large for one page of replies is YouTube's, without loading the replies", async () => {
    const { client, requestedTokens } = makeCommentClient({
      comments: [
        { id: "eleven", replyCount: "11", repliesToken: "replies1" },
        { id: "many", replyCount: "1.2K", repliesToken: "replies2" },
      ],
    });

    const page = await getCommentsJson(makeCommentRoutes(client));

    expect(page.comments.map((c: any) => c.replies.replyCount)).toEqual([11, 1200]);
    expect(requestedTokens).toEqual([]);
  });

  test("a reply whose replies are all behind Show more replies is counted by loading them", async () => {
    const { client } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "20", repliesToken: "replies1" }] },
      {
        replies1: {
          comments: [
            { id: "a", replies: { comments: [], next: "repliesA" } },
            { id: "b", replies: { comments: [], next: "repliesB" } },
            { id: "c", replies: { comments: [], next: "repliesFailing" } },
          ],
        },
        repliesA: { comments: [reply("a.1"), reply("a.2")] },
        repliesB: { comments: [] },
      },
    );
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];

    const replies = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));

    // c's replies cannot be counted, but there is something to load, so it stays possible to open them.
    expect(replies.comments.map((c: any) => c.replies?.replyCount)).toEqual([2, undefined, 1]);
    const underA = await getCommentsJson(routes, continuationQuery(replies.comments[0].replies.continuation));
    expect(commentIds(underA)).toEqual(["a.1", "a.2"]);
  });

  test("opening replies that were counted moments ago asks YouTube for nothing more", async () => {
    const { client, requestedTokens } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "2", repliesToken: "replies1" }] },
      { replies1: { comments: [{ id: "a", replies: { comments: [reply("a.1")] } }] } },
    );
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];

    const replies = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));
    const nested = await getCommentsJson(routes, continuationQuery(replies.comments[0].replies.continuation));

    expect([commentIds(replies), commentIds(nested)]).toEqual([["a"], ["a.1"]]);
    expect(requestedTokens).toEqual(["replies1"]);
  });

  test("opening the replies to several replies on a page loads that page once", async () => {
    const { client, requestedTokens } = makeCommentClient(
      { comments: [{ id: "parent", replyCount: "30", repliesToken: "replies1" }] },
      {
        replies1: {
          comments: [
            { id: "a", replies: { comments: [reply("a.1")] } },
            { id: "b", replies: { comments: [reply("b.1")] } },
          ],
        },
      },
    );
    const routes = makeCommentRoutes(client);
    const parent = (await getCommentsJson(routes)).comments[0];

    const replies = await getCommentsJson(routes, continuationQuery(parent.replies.continuation));
    for (const { commentId, replies: nested } of replies.comments) {
      expect(commentIds(await getCommentsJson(routes, continuationQuery(nested.continuation)))).toEqual([`${commentId}.1`]);
    }

    expect(requestedTokens).toEqual(["replies1"]);
  });

  test("counting stops at 30 requests a minute and goes on in the next minute", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `c${i}`);
    const { client, requestedTokens } = makeCommentClient(
      { comments: ids.map((id) => ({ id, replyCount: "5", repliesToken: `replies-${id}` })) },
      Object.fromEntries(ids.map((id) => [`replies-${id}`, { comments: [reply(`${id}.1`)] }])),
    );
    const routes = makeCommentRoutes(client);
    const counts = async () => (await getCommentsJson(routes)).comments.map((c: any) => c.replies.replyCount);
    try {
      expect(await counts()).toEqual([...Array(30).fill(1), ...Array(10).fill(5)]);
      expect(requestedTokens).toHaveLength(30);

      setSystemTime(new Date(Date.now() + 61_000));
      expect(await counts()).toEqual(Array(40).fill(1));
      expect(requestedTokens).toHaveLength(40);
    } finally {
      setSystemTime();
    }
  });

  test("a refused request stops the counting for ten minutes, while comments and replies still load", async () => {
    const pages: Record<string, { comments: { id: string }[] }> = { "replies-later": { comments: [reply("r1")] } };
    const { client, requestedTokens } = makeCommentClient(
      {
        comments: [
          { id: "refused", replyCount: "2", repliesToken: "replies-refused" },
          { id: "later", replyCount: "3", repliesToken: "replies-later" },
        ],
      },
      pages,
    );
    const routes = makeCommentRoutes(client);
    const counts = async () => (await getCommentsJson(routes)).comments.map((c: any) => c.replies.replyCount);
    try {
      expect(await counts()).toEqual([2, 1]);
      pages["replies-refused"] = { comments: [reply("r2")] };

      setSystemTime(new Date(Date.now() + 9 * 60_000));
      requestedTokens.length = 0;
      const page = await getCommentsJson(routes);
      expect(page.comments.map((c: any) => c.replies.replyCount)).toEqual([2, 3]);
      expect(requestedTokens).toEqual([]);
      const replies = await getCommentsJson(routes, continuationQuery(page.comments[0].replies.continuation));
      expect(commentIds(replies)).toEqual(["r2"]);

      setSystemTime(new Date(Date.now() + 2 * 60_000));
      expect(await counts()).toEqual([1, 1]);
    } finally {
      setSystemTime();
    }
  });

  test("a count that fails or takes too long leaves YouTube's count and does not hold up the comments", async () => {
    const { client } = makeCommentClient({
      comments: [
        { id: "failing", replyCount: "3", repliesToken: "replies-failing" },
        { id: "hanging", replyCount: "4", repliesToken: "replies-hanging" },
      ],
    });
    const execute = client.actions.execute;
    client.actions.execute = (endpoint, args) =>
      args.continuation === "replies-hanging" ? new Promise(() => {}) : execute(endpoint, args);

    const page = await getCommentsJson(makeCommentRoutes(client, 20));

    expect(page.comments.map((c: any) => c.replies.replyCount)).toEqual([3, 4]);
  });
});

describe("comment sort order and lookup failures", () => {
  test.each([
    ["?sort_by=new", "NEWEST_FIRST"],
    ["?sort_by=top", "TOP_COMMENTS"],
    ["", "TOP_COMMENTS"],
  ])("the query %p asks youtubei.js for %s", async (query, sortMode) => {
    const { client, sortModes } = makeCommentClient({ comments: [{ id: "c1" }] });

    const page = await getCommentsJson(makeCommentRoutes(client), query);

    expect(sortModes).toEqual([sortMode]);
    expect(commentIds(page)).toEqual(["c1"]);
  });

  test.each([
    ["Comments are disabled for this video", 404, { error: "Comments not found" }],
    ["Comments are turned off", 404, { error: "Comments not found" }],
    ["Upstream answered 500", 500, { error: "Upstream answered 500" }],
  ])("a lookup failing with %p answers %d", async (message, status, body) => {
    const routes = makeCommentRoutes({
      getComments: async () => {
        throw new Error(message);
      },
    });

    const res = await routes.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}`), origin);

    expect([res.status, await res.json()]).toEqual([status, body]);
  });
});
