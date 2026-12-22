import { Parser, YT } from "youtubei.js";

export interface RawComment {
  id: string;
  /** The count YouTube shows on a top-level comment; it sends none on a reply. */
  replyCount?: string;
  /** YouTube's continuation for the replies, which is how it sends those of a top-level comment. */
  repliesToken?: string;
  /** Replies sent along with the comment, which is how YouTube sends replies to a reply. */
  replies?: RawPage;
}

export interface RawPage {
  comments: RawComment[];
  /** YouTube's continuation for the page after this one. */
  next?: string;
}

function continuationCommand(token: string) {
  return { continuationCommand: { token, request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" } };
}

/** A continuation YouTube loads on scroll. */
function continuationItem(token: string) {
  return { continuationItemRenderer: { continuationEndpoint: continuationCommand(token) } };
}

/** A continuation behind a "Show more replies" button, which has no `continuationEndpoint`. */
function showMoreReplies(token: string) {
  return {
    continuationItemRenderer: {
      button: { buttonRenderer: { text: { runs: [{ text: "Show more replies" }] }, command: continuationCommand(token) } },
    },
  };
}

function threadItem(comment: RawComment): Record<string, unknown> {
  const subThreads = comment.repliesToken
    ? [continuationItem(comment.repliesToken)]
    : comment.replies && pageItems(comment.replies, showMoreReplies);
  return {
    commentThreadRenderer: {
      commentViewModel: { commentViewModel: { commentId: comment.id, commentKey: `key-${comment.id}` } },
      ...(subThreads ? { replies: { commentRepliesRenderer: { subThreads } } } : {}),
    },
  };
}

function pageItems(page: RawPage, nextItem: (token: string) => Record<string, unknown>) {
  return [...page.comments.map(threadItem), ...(page.next ? [nextItem(page.next)] : [])];
}

function commentPayloads(page: RawPage): Record<string, unknown>[] {
  return page.comments.flatMap((comment) => [
    {
      payload: {
        commentEntityPayload: {
          key: `key-${comment.id}`,
          properties: { content: { content: `Text of ${comment.id}` }, publishedTime: "1 day ago" },
          author: { channelId: "UC1111111111111111111111", displayName: "@user" },
          toolbar: { likeCountNotliked: "1", replyCount: comment.replyCount ?? "" },
        },
      },
    },
    ...(comment.replies ? commentPayloads(comment.replies) : []),
  ]);
}

function response(page: RawPage, endpoints: Record<string, unknown>[]) {
  return {
    onResponseReceivedEndpoints: endpoints,
    frameworkUpdates: { entityBatchUpdate: { mutations: commentPayloads(page) } },
  };
}

/**
 * An InnerTube client answering comment requests with YouTube's JSON run through youtubei.js's own
 * parser: `first` for a video's first page and `byToken` for each of YouTube's continuations.
 */
export function makeCommentClient(first: RawPage, byToken: Record<string, RawPage> = {}, count = "1") {
  const requestedTokens: string[] = [];
  const sortModes: string[] = [];
  const actions = {
    async execute(_endpoint: string, args: { continuation: string }) {
      requestedTokens.push(args.continuation);
      const page = byToken[args.continuation];
      if (!page) throw new Error(`Request to /next failed for ${args.continuation}`);
      const isReplyPage = args.continuation.startsWith("replies");
      return Parser.parseResponse(
        response(page, [
          { appendContinuationItemsAction: { continuationItems: pageItems(page, isReplyPage ? showMoreReplies : continuationItem) } },
        ]) as any,
      );
    },
  };
  const client = {
    actions,
    async getComments(_videoId: string, sortMode: string) {
      sortModes.push(sortMode);
      return new YT.Comments(
        actions as any,
        response(first, [
          { reloadContinuationItemsCommand: { continuationItems: [{ commentsHeaderRenderer: { countText: { runs: [{ text: count }] } } }] } },
          { reloadContinuationItemsCommand: { continuationItems: pageItems(first, continuationItem) } },
        ]) as any,
      );
    },
  };
  return { client, requestedTokens, sortModes };
}
