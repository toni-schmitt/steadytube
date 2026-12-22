/**
 * What a comment `continuation` stands for. The token carries it all, so it loads for as long as
 * YouTube accepts its own continuation: a video left open for hours, or across a restart of the
 * daemon, can still load its replies.
 */
export interface CommentToken {
  videoId: string;
  /** YouTube's continuation for the page to load. */
  page: string;
  /** For replies to a reply: the reply on that page whose own replies to return. */
  parentId?: string;
}

// Neither YouTube's IDs nor its continuations contain this. The parts stay unencoded because the
// continuation grows with every page, to several kilobytes, and has to fit in a request URL.
const SEPARATOR = "~";

export function encodeCommentToken({ videoId, page, parentId = "" }: CommentToken): string {
  return [videoId, page, parentId].join(SEPARATOR);
}

/** Returns null for a token `encodeCommentToken` did not make. */
export function decodeCommentToken(token: string): CommentToken | null {
  const [videoId, page, parentId, ...rest] = token.split(SEPARATOR);
  if (!videoId || !page || parentId === undefined || rest.length > 0) return null;
  return { videoId, page, ...(parentId ? { parentId } : {}) };
}
