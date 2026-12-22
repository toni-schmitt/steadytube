import { YTNodes, type Helpers, type Innertube, type YT } from "youtubei.js";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { Logger } from "../logger.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { decodeCommentToken, encodeCommentToken } from "../innertube/comment-token.ts";
import type { InvidiousComment } from "../innertube/invidious-types.ts";
import { mapCommentThreadToInvidious, parseCompactNumber } from "../innertube/mappers.ts";
import { withTimeoutNull } from "../media/with-timeout.ts";

type CommentEndpoints = YT.Comments["page"]["on_response_received_endpoints"];

interface CommentList {
  threads: YTNodes.CommentThread[];
  /** YouTube's continuation for the rest of the list. */
  next?: string;
}

/** YouTube sends up to this many replies at once, so one request can count them. */
const MAX_COUNTED_REPLIES = 10;

// YouTube answers 403 when it gets too many requests, and a page of comments can take 20 to count.
// Beyond this many a minute, and for a while after a refusal, YouTube's own counts are used.
const COUNT_REQUESTS_PER_MINUTE = 30;
const COUNT_PAUSE_AFTER_FAILURE_MS = 10 * 60 * 1000;

const NO_COMMENTS = { comments: [], continuation: null };

export class CommentRoutes {
  /**
   * Loaded lists by YouTube's continuation. Opening replies that were counted, or that came with a
   * page that is already open, is then no second request.
   */
  private readonly loadedLists = new TtlLruCache<string, CommentList>(100, 5 * 60 * 1000);
  private countWindow = { endsAt: 0, requestsLeft: 0 };

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger,
    private readonly replyCountTimeoutMs = 2000,
  ) {}

  /**
   * GET /api/v1/comments/:id?sort_by=top|new&continuation=...
   */
  async handleComments(videoId: string, url: URL, origin: string): Promise<Response> {
    const continuation = url.searchParams.get("continuation");
    const sortBy = url.searchParams.get("sort_by");

    // After an empty reply list, FreeTube asks for the replies again with an empty continuation. The
    // first page would then show up as replies to that comment. A request for the first page has an
    // empty continuation too, but also a sort_by.
    if (continuation === "" && sortBy === null) return Response.json(NO_COMMENTS);

    try {
      if (continuation) return Response.json(await this.continueComments(videoId, continuation, origin));

      const client = await this.innertube.getClient();
      const sortMode = sortBy?.toLowerCase() === "new" ? "NEWEST_FIRST" : "TOP_COMMENTS";
      const page = await client.getComments(videoId, sortMode);
      return Response.json({
        commentCount: parseCompactNumber(page.header?.count),
        ...(await this.serializeComments(client, listOfPage(page.page.on_response_received_endpoints), videoId, origin)),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Comments fetch failed", { videoId, error: msg });
      if (/disabled|not found|turned off/i.test(msg)) {
        return Response.json({ error: "Comments not found" }, { status: 404 });
      }
      return Response.json({ error: msg }, { status: 500 });
    }
  }

  /** The next page of comments or replies, or the replies nested under one of a page's replies. */
  private async continueComments(videoId: string, continuation: string, origin: string) {
    const token = decodeCommentToken(continuation);
    if (!token || token.videoId !== videoId) return NO_COMMENTS;

    const client = await this.innertube.getClient();
    let page = token.page;
    let list = await this.loadList(client, page);
    if (token.parentId) {
      let parent = findThread(list.threads, token.parentId);
      if (!parent && list.next) {
        // YouTube ranks replies by likes, so the parent can have moved to the next page since.
        page = list.next;
        list = await this.loadList(client, page);
        parent = findThread(list.threads, token.parentId);
      }
      // FreeTube shows an error to the user, but not that a list came back empty.
      if (!parent) throw new Error("YouTube's answer no longer has the reply these belong to");
      list = nestedReplies(parent);
    }
    return this.serializeComments(client, list, videoId, origin, page);
  }

  private async loadList(client: Innertube, page: string): Promise<CommentList> {
    const loaded = this.loadedLists.get(page);
    if (loaded) return loaded;
    const list = await loadPage(client, page);
    this.loadedLists.set(page, list);
    return list;
  }

  /** `page` is YouTube's continuation for the page the list is from; a video's first page has none. */
  private async serializeComments(client: Innertube, list: CommentList, videoId: string, origin: string, page?: string) {
    const comments = await Promise.all(
      list.threads.map(async (thread) => {
        const continuation = replyToken(thread, videoId, page);
        const replyCount = continuation ? await this.countReplies(client, thread) : 0;
        const replies: InvidiousComment["replies"] =
          continuation && replyCount > 0 ? { replyCount, continuation } : undefined;
        return mapCommentThreadToInvidious(thread, origin, replies);
      }),
    );
    return {
      videoId,
      comments: comments.filter((comment) => comment !== null),
      continuation: list.next ? encodeCommentToken({ videoId, page: list.next }) : null,
    };
  }

  /**
   * YouTube's count for a comment includes replies it does not show, sometimes all of them, and
   * for a reply it sends no count. Small and missing counts are therefore counted from the replies
   * themselves. If those are not all there, the larger of both numbers is the closest known.
   */
  private async countReplies(client: Innertube, thread: YTNodes.CommentThread): Promise<number> {
    const youtubeCount = parseCompactNumber(thread.comment?.reply_count);
    if (youtubeCount > MAX_COUNTED_REPLIES) return youtubeCount;

    const sent = nestedReplies(thread);
    const rest = sent.next ? await this.loadRepliesToCount(client, sent.next) : null;
    const { count, complete } = countLoaded(
      rest ? { threads: [...sent.threads, ...rest.threads], next: rest.next } : sent,
    );
    return complete ? count : Math.max(count, youtubeCount, 1);
  }

  /** Null when it is not possible right now, because comments are worth more than exact counts. */
  private async loadRepliesToCount(client: Innertube, page: string): Promise<CommentList | null> {
    const loaded = this.loadedLists.get(page);
    if (loaded) return loaded;
    if (!this.takeCountRequest()) return null;

    const request = this.loadList(client, page).catch((err) => {
      this.pauseCounting(err);
      return null;
    });
    return withTimeoutNull(request, this.replyCountTimeoutMs);
  }

  private takeCountRequest(): boolean {
    if (Date.now() >= this.countWindow.endsAt) {
      this.countWindow = { endsAt: Date.now() + 60_000, requestsLeft: COUNT_REQUESTS_PER_MINUTE };
    }
    return this.countWindow.requestsLeft-- > 0;
  }

  private pauseCounting(err: unknown): void {
    this.countWindow = { endsAt: Date.now() + COUNT_PAUSE_AFTER_FAILURE_MS, requestsLeft: 0 };
    this.logger.debug("Reply counting paused", { error: err instanceof Error ? err.message : String(err) });
  }
}

async function loadPage(client: Innertube, page: string): Promise<CommentList> {
  const response = await client.actions.execute("next", { continuation: page, parse: true });
  return listOfPage(response.on_response_received_endpoints);
}

function listOfPage(endpoints: CommentEndpoints): CommentList {
  if (!endpoints) throw new Error("YouTube's answer has no comment list");
  return listOfItems(
    Array.from(endpoints).flatMap((endpoint) => ("contents" in endpoint ? Array.from(endpoint.contents ?? []) : [])),
  );
}

function listOfItems(items: Iterable<Helpers.YTNode>): CommentList {
  const list: CommentList = { threads: [] };
  for (const item of items) {
    if (item.is(YTNodes.CommentThread)) list.threads.push(item);
    else if (item.is(YTNodes.ContinuationItem)) list.next = continuationOf(item);
  }
  return list;
}

/** The replies YouTube sent along with a comment, or only the continuation to load them. */
function nestedReplies(thread: YTNodes.CommentThread): CommentList {
  return listOfItems(thread.comment_replies_data?.sub_threads ?? []);
}

/** The replies in a list at any depth, as in YouTube's own counts, and whether that is all of them. */
function countLoaded(list: CommentList): { count: number; complete: boolean } {
  let count = list.threads.length;
  let complete = !list.next;
  for (const thread of list.threads) {
    const nested = countLoaded(nestedReplies(thread));
    count += nested.count;
    complete &&= nested.complete;
  }
  return { count, complete };
}

/** "Show more replies" has its continuation on the button; the others have it on the item. */
function continuationOf(item: YTNodes.ContinuationItem): string | undefined {
  return item.button?.endpoint.payload?.token ?? item.endpoint.payload?.token;
}

function findThread(threads: YTNodes.CommentThread[], commentId: string): YTNodes.CommentThread | undefined {
  for (const thread of threads) {
    if (thread.comment?.comment_id === commentId) return thread;
    const nested = findThread(nestedReplies(thread).threads, commentId);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * YouTube sends a continuation for the replies to a comment, but sends the replies to a reply along
 * with it. The token for those names the page they came with and the reply they belong to.
 */
function replyToken(thread: YTNodes.CommentThread, videoId: string, page?: string): string | undefined {
  const replies = nestedReplies(thread);
  if (replies.threads.length === 0) {
    return replies.next && encodeCommentToken({ videoId, page: replies.next });
  }
  return page && encodeCommentToken({ videoId, page, parentId: thread.comment?.comment_id });
}
