import type { Logger } from "../logger.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { ContinuationStore } from "../innertube/continuation-store.ts";
import { mapCommentThreadToInvidious, parseCompactNumber } from "../innertube/mappers.ts";

interface CommentContinuation {
  kind: "comments" | "replies" | "replies_page";
  videoId: string;
  source: any;
}

export class CommentRoutes {
  private readonly commentContinuations = new ContinuationStore<CommentContinuation>(500, 15 * 60 * 1000);

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger,
  ) {}

  /**
   * GET /api/v1/comments/:id?sort_by=top|new&continuation=...
   */
  async handleComments(videoId: string, url: URL, origin: string): Promise<Response> {
    const continuationToken = url.searchParams.get("continuation") || "";
    const sortBy = (url.searchParams.get("sort_by") || "top").toLowerCase();

    try {
      // Handle pagination or reply thread expansion (strictly bound to videoId)
      if (continuationToken) {
        const state = this.commentContinuations.get(continuationToken);
        if (!state || state.videoId !== videoId) {
          return Response.json({ comments: [], continuation: null });
        }

        if (state.kind === "replies" || state.kind === "replies_page") {
          const repliesObj: any =
            state.kind === "replies"
              ? await state.source.getReplies()
              : await state.source.getContinuation();
          const replyItems: unknown[] = repliesObj?.replies || repliesObj?.contents || [];
          const comments = replyItems
            .map((r: unknown) => mapCommentThreadToInvidious(r as Record<string, any>, origin))
            .filter((x): x is NonNullable<typeof x> => x !== null);
          const nextToken = repliesObj?.has_continuation
            ? this.commentContinuations.put({ kind: "replies_page", videoId, source: repliesObj })
            : null;
          return Response.json({ comments, continuation: nextToken });
        }

        const nextPage: any = await state.source.getContinuation();
        return Response.json(this.serializeCommentsPage(nextPage, origin, videoId));
      }

      const client = await this.innertube.getClient();
      const sortMode = sortBy === "new" ? "NEWEST_FIRST" : "TOP_COMMENTS";
      const page: any = await client.getComments(videoId, sortMode);
      return Response.json(this.serializeCommentsPage(page, origin, videoId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Comments fetch failed", { videoId, error: msg });
      if (/disabled|not found|turned off/i.test(msg)) {
        return Response.json({ error: "Comments not found" }, { status: 404 });
      }
      return Response.json({ error: msg }, { status: 500 });
    }
  }

  private serializeCommentsPage(page: any, origin: string, videoId: string) {
    const threads: any[] = page?.contents || [];
    const comments = [];

    for (const thread of threads) {
      let replyToken: string | undefined;
      if (thread?.has_replies) {
        replyToken = this.commentContinuations.put({
          kind: "replies",
          videoId,
          source: thread,
        });
      }
      const mapped = mapCommentThreadToInvidious(thread, origin, replyToken);
      if (mapped) comments.push(mapped);
    }

    const nextToken = page?.has_continuation
      ? this.commentContinuations.put({ kind: "comments", videoId, source: page })
      : null;

    return {
      commentCount: parseCompactNumber(page?.header?.count),
      videoId,
      comments,
      continuation: nextToken,
    };
  }
}
