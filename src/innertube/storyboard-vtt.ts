import { rewriteImageToOrigin } from "./mapper-helpers.ts";

export function buildStoryboardWebVtt(
  boards: Array<{
    template_url: string;
    thumbnail_width: number;
    thumbnail_height: number;
    thumbnail_count: number;
    interval: number;
    columns: number;
    rows: number;
    storyboard_count?: number;
  }>,
  durationSec: number,
  targetHeight: number,
  origin: string,
): string {
  if (!boards || durationSec <= 0) {
    return "WEBVTT\n\n";
  }

  // Pick the usable board closest to the requested height (usually 90px in FreeTube); a closer
  // board without thumbnails or a grid would otherwise yield an empty track.
  const chosen = boards
    .filter((b) => b.template_url && b.columns * b.rows > 0 && b.thumbnail_count > 0)
    .sort((a, b) => Math.abs(a.thumbnail_height - targetHeight) - Math.abs(b.thumbnail_height - targetHeight))[0];
  if (!chosen) return "WEBVTT\n\n";

  const perSheet = chosen.columns * chosen.rows;
  const sheetCount = Math.ceil(chosen.thumbnail_count / perSheet);
  // Without an interval, the thumbnails that exist share the whole duration.
  const stepSec = chosen.interval > 0 ? chosen.interval / 1000 : durationSec / chosen.thumbnail_count;

  // From whole milliseconds, so that rounding carries into the minutes instead of printing ":60.000".
  const fmtTime = (totalSec: number): string => {
    const totalMs = Math.round(totalSec * 1000);
    const hrs = Math.floor(totalMs / 3_600_000);
    const mins = Math.floor(totalMs / 60_000) % 60;
    const secs = Math.floor(totalMs / 1000) % 60;
    const ms = totalMs % 1000;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
  };

  let vtt = "WEBVTT\n\n";
  let currentSec = 0;
  let rendered = 0;

  for (let sheet = 0; sheet < sheetCount; sheet++) {
    const rawSheetUrl = chosen.template_url.replace("$M", String(sheet));
    const sheetUrl = rewriteImageToOrigin(rawSheetUrl, origin);
    let x = 0;
    let y = 0;

    for (let i = 0; i < perSheet && rendered < chosen.thumbnail_count; i++) {
      const nextSec = currentSec + stepSec;
      vtt += `${fmtTime(currentSec)} --> ${fmtTime(nextSec)}\n`;
      vtt += `${sheetUrl}#xywh=${x},${y},${chosen.thumbnail_width},${chosen.thumbnail_height}\n\n`;
      currentSec = nextSec;
      rendered++;
      x += chosen.thumbnail_width;
      if (x >= chosen.thumbnail_width * chosen.columns) {
        x = 0;
        y += chosen.thumbnail_height;
      }
    }
  }

  return vtt;
}
