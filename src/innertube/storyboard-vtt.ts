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
  if (!boards || boards.length === 0 || durationSec <= 0) {
    return "WEBVTT\n\n";
  }

  // Pick board closest to requested height (usually 90px in FreeTube)
  const chosen = [...boards].sort(
    (a, b) => Math.abs(a.thumbnail_height - targetHeight) - Math.abs(b.thumbnail_height - targetHeight),
  )[0]!;

  const perSheet = chosen.columns * chosen.rows;
  if (perSheet <= 0 || chosen.thumbnail_count <= 0) return "WEBVTT\n\n";

  const sheetCount = Math.ceil(chosen.thumbnail_count / perSheet);
  const stepSec = chosen.interval > 0 ? chosen.interval / 1000 : durationSec / (sheetCount * perSheet);

  const fmtTime = (totalSec: number): string => {
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${secs.toFixed(3).padStart(6, "0")}`;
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
