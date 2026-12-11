import { rebindThumbnailsOrigin, rebindUrlOrigin } from "../innertube/mappers.ts";

function rebindBrowseItemOrigin(
  item: Record<string, unknown>,
  fromOrigin: string,
  toOrigin: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  if (Array.isArray(item.videoThumbnails)) {
    copy.videoThumbnails = rebindThumbnailsOrigin(
      item.videoThumbnails as Array<{ url: string }>,
      fromOrigin,
      toOrigin,
    );
  }
  if (Array.isArray(item.authorThumbnails)) {
    copy.authorThumbnails = rebindThumbnailsOrigin(
      item.authorThumbnails as Array<{ url: string }>,
      fromOrigin,
      toOrigin,
    );
  }
  if (typeof item.playlistThumbnail === "string") {
    copy.playlistThumbnail = rebindUrlOrigin(item.playlistThumbnail, fromOrigin, toOrigin);
  }
  if (Array.isArray(item.videos)) {
    copy.videos = (item.videos as Array<Record<string, unknown>>).map((v) =>
      Array.isArray(v.videoThumbnails)
        ? {
            ...v,
            videoThumbnails: rebindThumbnailsOrigin(
              v.videoThumbnails as Array<{ url: string }>,
              fromOrigin,
              toOrigin,
            ),
          }
        : v,
    );
  }
  return copy;
}

export function rebindBrowseItemsOrigin(
  items: Array<Record<string, unknown>>,
  fromOrigin: string,
  toOrigin: string,
): Array<Record<string, unknown>> {
  return items.map((item) => rebindBrowseItemOrigin(item, fromOrigin, toOrigin));
}
