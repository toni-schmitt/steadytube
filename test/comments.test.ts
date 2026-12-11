import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { CommentRoutes } from "../src/routes/browse-comments.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

const origin = "http://127.0.0.1:8787";
const videoId = "dQw4w9WgXcQ";

function commentThread(commentId: string, commentFields: Record<string, unknown> = {}) {
  return {
    comment: {
      comment_id: commentId,
      author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
      content: { text: `Text of ${commentId}` },
      published_time: "1 day ago",
      like_count: "1",
      ...commentFields,
    },
    has_replies: false,
  };
}

function makeCommentRoutes(getComments: (videoId: string, sortBy: string) => Promise<unknown>) {
  const innertube = { getClient: async () => ({ getComments }) };
  return new CommentRoutes(innertube as unknown as AnonymousInnertubeProvider, noopLogger);
}

async function getCommentsJson(routes: CommentRoutes, query = ""): Promise<any> {
  const res = await routes.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}${query}`), origin);
  expect(res.status).toBe(200);
  return res.json();
}

describe("comment pages", () => {
  test("a comment continuation token returns the next page for the video it was issued for and an empty list for another video", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-comment-token-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;

      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: {
          async getClient() {
            return {
              async getComments(vid: string) {
                return {
                  header: { count: "2" },
                  contents: [
                    {
                      comment: {
                        comment_id: `c_${vid}_1`,
                        author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                        content: { text: `Comment on ${vid}` },
                        published_time: "1 day ago",
                        like_count: "1",
                      },
                      has_replies: false,
                    },
                  ],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      header: { count: "2" },
                      contents: [
                        {
                          comment: {
                            comment_id: `c_${vid}_2`,
                            author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                            content: { text: `Page 2 on ${vid}` },
                            published_time: "1 day ago",
                            like_count: "2",
                          },
                          has_replies: false,
                        },
                      ],
                      has_continuation: false,
                    };
                  },
                };
              },
              async search() {
                const g = ++sGen;
                return {
                  results: [makeVid(`gen${g}_page1`, `G${g} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (g === 1) {
                      errGen1ContStarted();
                      await new Promise<void>((_, reject) => { rejectGen1Cont = reject; });
                    }
                    return {
                      results: [makeVid(`gen${g}_page2`, `G${g} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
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
      expect(sameVidComments.comments[0].commentId).toBe("c_dQw4w9WgXcQ_2");
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("comments for an invalid video ID get 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-comment-bad-id-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;

      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: {
          async getClient() {
            return {
              async getComments(vid: string) {
                return {
                  header: { count: "2" },
                  contents: [
                    {
                      comment: {
                        comment_id: `c_${vid}_1`,
                        author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                        content: { text: `Comment on ${vid}` },
                        published_time: "1 day ago",
                        like_count: "1",
                      },
                      has_replies: false,
                    },
                  ],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      header: { count: "2" },
                      contents: [
                        {
                          comment: {
                            comment_id: `c_${vid}_2`,
                            author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                            content: { text: `Page 2 on ${vid}` },
                            published_time: "1 day ago",
                            like_count: "2",
                          },
                          has_replies: false,
                        },
                      ],
                      has_continuation: false,
                    };
                  },
                };
              },
              async search() {
                const g = ++sGen;
                return {
                  results: [makeVid(`gen${g}_page1`, `G${g} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (g === 1) {
                      errGen1ContStarted();
                      await new Promise<void>((_, reject) => { rejectGen1Cont = reject; });
                    }
                    return {
                      results: [makeVid(`gen${g}_page2`, `G${g} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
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
    const parent = {
      ...commentThread("parent", { reply_count: "3" }),
      has_replies: true,
      // In youtubei.js, getReplies() returns the thread with its first replies loaded, and each
      // getContinuation() a page of further replies; both list them under `replies`.
      async getReplies() {
        return {
          replies: [commentThread("reply1"), commentThread("reply2")],
          has_continuation: true,
          async getContinuation() {
            return {
              replies: [commentThread("reply3")],
              has_continuation: true,
              async getContinuation() {
                return { replies: [commentThread("reply4")], has_continuation: false };
              },
            };
          },
        };
      },
    };
    const routes = makeCommentRoutes(async () => ({ header: { count: "1" }, contents: [parent], has_continuation: false }));

    const page = await getCommentsJson(routes);
    expect(page.comments[0].replies).toEqual({ replyCount: 3, continuation: expect.any(String) });

    const replies = await getCommentsJson(routes, `?continuation=${encodeURIComponent(page.comments[0].replies.continuation)}`);
    expect(replies.comments.map((c: any) => c.commentId)).toEqual(["reply1", "reply2"]);
    expect(replies.continuation).toEqual(expect.any(String));

    const more = await getCommentsJson(routes, `?continuation=${encodeURIComponent(replies.continuation)}`);
    expect(more).toEqual({ comments: [expect.objectContaining({ commentId: "reply3" })], continuation: expect.any(String) });

    const last = await getCommentsJson(routes, `?continuation=${encodeURIComponent(more.continuation)}`);
    expect(last).toEqual({ comments: [expect.objectContaining({ commentId: "reply4" })], continuation: null });
  });
});

describe("comment sort order and lookup failures", () => {
  test.each([
    ["?sort_by=new", "NEWEST_FIRST"],
    ["?sort_by=top", "TOP_COMMENTS"],
    ["", "TOP_COMMENTS"],
  ])("the query %p asks youtubei.js for %s", async (query, sortMode) => {
    const sortModes: string[] = [];
    const routes = makeCommentRoutes(async (_videoId, sortBy) => {
      sortModes.push(sortBy);
      return { contents: [commentThread("c1")], has_continuation: false };
    });

    const page = await getCommentsJson(routes, query);

    expect(sortModes).toEqual([sortMode]);
    expect(page.comments.map((c: any) => c.commentId)).toEqual(["c1"]);
  });

  test.each([
    ["Comments are disabled for this video", 404, { error: "Comments not found" }],
    ["Comments are turned off", 404, { error: "Comments not found" }],
    ["Upstream answered 500", 500, { error: "Upstream answered 500" }],
  ])("a lookup failing with %p answers %d", async (message, status, body) => {
    const routes = makeCommentRoutes(async () => {
      throw new Error(message);
    });

    const res = await routes.handleComments(videoId, new URL(`${origin}/api/v1/comments/${videoId}`), origin);

    expect([res.status, await res.json()]).toEqual([status, body]);
  });
});
