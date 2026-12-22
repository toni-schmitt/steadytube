import fs from "node:fs";
import path from "node:path";
import type { EphemeralFileEntry, EphemeralStore } from "../cache/ephemeral-store.ts";
import { Semaphore } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import {
  type AdaptiveFormatOutput,
  buildProxyPlaybackUrl,
  formatCompactCount,
  parseUploadDateToUnixSec,
} from "../innertube/mappers.ts";
import {
  hasValidGlobalMp4Sidx,
  probeLocalFileDashRanges,
  probeMp4TrackMetadata,
  type ProbedMp4TrackMetadata,
} from "./container-probe.ts";
import type { DiskWorkTracker } from "./disk-work.ts";
import type { InnertubeMetaHints } from "./innertube-hints.ts";
import { assembleInvidiousVideoPayload, collectCaptions } from "./invidious-payload.ts";
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  formatDashLayoutKey,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
} from "./stream-target.ts";
import {
  extractUrlMeta,
  getYtDlpFormatApproxSize,
  getYtDlpFormatExactClen,
  isYtDlpFormatDrc,
  parseNumericItag,
  resolveAudioTrackMeta,
  selectColdTier3Formats,
} from "./ytdlp-formats.ts";
import {
  BudgetExceededError,
  YtDlpError,
  type YtDlpFormat,
  type YtDlpRunner,
  type YtDlpVideoInfo,
} from "./ytdlp.ts";

export interface ColdTier3State {
  coldTier3Inflight: Map<string, Promise<ResolvedVideoRecord>>;
  coldTier3Semaphore: Semaphore;
}

export function createColdTier3State(): ColdTier3State {
  return {
    coldTier3Inflight: new Map<string, Promise<ResolvedVideoRecord>>(),
    coldTier3Semaphore: new Semaphore(2, 256),
  };
}

export interface DownloadWithAuthFallbackDeps {
  config: AppConfig;
  ytDlp: YtDlpRunner;
  diskWork: DiskWorkTracker;
}

export interface BuildResolvedFromEphemeralBufferDeps
  extends DownloadWithAuthFallbackDeps,
    ColdTier3State {
  ephemeralStore: EphemeralStore;
  ensureDashIndexedFile: (
    filePath: string,
    mimeType: string,
    reserveKey?: string,
    alreadyRegisteredSize?: number,
  ) => Promise<string>;
  attachVerifiedLocalHashes: (
    filePath: string,
    ranges: DashRangeIdentity | undefined,
  ) => DashRangeIdentity | undefined;
  nextRecordGen: () => number;
}

// Where one cold Tier 3 track is written: a reusable cached file, or a freshly claimed path.
interface ColdSlot {
  wasCached: boolean;
  existingEntry: EphemeralFileEntry | null;
  prevSize: number;
  storageFormatId: string;
  outPath: string;
  storeKey: string;
  releaseClaim: () => void;
}

// One track of a cold Tier 3 build. Video and audio run the same sequence; only these differ.
interface ColdTrack {
  kind: "video" | "audio";
  mimeType: "video/mp4" | "audio/mp4";
  fid: string;
  slot: ColdSlot;
  reserveKey: string;
  selector: string;
  matchedFmt: YtDlpFormat | null;
  expectedBytes: number;
  expectedExactClen: number;
  sourceRev: string | null;
  sourceXtags: string | null;
  // Why the probed file cannot serve as this track (wrong track type, too tall), or null.
  rejectProbed: (probed: ProbedMp4TrackMetadata | null) => string | null;
  downloaded: boolean;
}

function isTerminalLookupError(err: unknown, useAuth: boolean, authEnabled: boolean): boolean {
  if (!(err instanceof YtDlpError)) return false;
  // An anonymous membership check says nothing about a configured account.
  if (err.kind === "members_only") return useAuth || !authEnabled;
  // As in the resolver, a sign-in prompt is final only if the request already used the account.
  if (err.kind === "auth_required") return useAuth;
  // yt-dlp also prefixes its temporary session limit with "Video unavailable".
  return err.kind === "unavailable" && !err.message.includes("This content isn't available, try again later");
}

export async function buildResolvedFromEphemeralBuffer(
  videoId: string,
  origin: string,
  hints: InnertubeMetaHints,
  deps: BuildResolvedFromEphemeralBufferDeps,
): Promise<ResolvedVideoRecord> {
  const inflightKey = videoId;
  const existingInflight = deps.coldTier3Inflight.get(inflightKey);
  if (existingInflight) {
    return existingInflight;
  }

  const work = deps.diskWork.trackDiskJob((async (): Promise<ResolvedVideoRecord> => {
    const maxH = deps.config.playback.ephemeralBuffer.maxFormatHeight;
    const authEnabled = deps.config.playback.authFallback.enabled;

    let ytInfo: YtDlpVideoInfo | null = null;
    let ytInfoUsedAuth = false;
    for (const useAuth of authEnabled ? [true, false] : [false]) {
      try {
        ytInfo = await deps.ytDlp.extractVideoInfo(videoId, { useAuth });
        ytInfoUsedAuth = useAuth;
        break;
      } catch (err) {
        // A generic selector can recover a missing listing, but a failed download
        // would mask a definitive 403 or 404 from the lookup.
        if (isTerminalLookupError(err, useAuth, authEnabled)) throw err;
      }
    }

    const durationSec = Math.max(1, Math.round(ytInfo?.duration || 60));

    const maxCacheBytes = deps.config.playback.ephemeralBuffer.maxCacheBytes;
    const { video: matchedVideoFmt, audio: matchedAudioFmt } = selectColdTier3Formats(
      ytInfo?.formats || [],
      maxH,
    );

    // Extract upstream source identity (`sourceRev` / `xtags` / exact `sourceClen`) so stale
    // or mismatched cached files are never reused under a new video revision.
    const videoUrlMeta = matchedVideoFmt ? extractUrlMeta(matchedVideoFmt.url, durationSec) : null;
    const audioUrlMeta = matchedAudioFmt ? extractUrlMeta(matchedAudioFmt.url, durationSec) : null;
    const videoSourceRev = videoUrlMeta && videoUrlMeta.lmt !== "0" ? videoUrlMeta.lmt : null;
    const audioSourceRev = audioUrlMeta && audioUrlMeta.lmt !== "0" ? audioUrlMeta.lmt : null;
    const videoSourceXtags = videoUrlMeta?.xtags ?? null;
    const audioSourceXtags = audioUrlMeta?.xtags ?? null;
    const expectedVideoExactClen = matchedVideoFmt ? getYtDlpFormatExactClen(matchedVideoFmt) : 0;
    const expectedAudioExactClen = matchedAudioFmt ? getYtDlpFormatExactClen(matchedAudioFmt) : 0;

    // Key cold Tier 3 cache files by selected format_id so cached tracks are NEVER
    // reused under a different codec/resolution/container representation.
    const videoFid = matchedVideoFmt ? `tier3-v-${matchedVideoFmt.format_id}` : "tier3-video";
    const audioFid = matchedAudioFmt ? `tier3-a-${matchedAudioFmt.format_id}` : "tier3-audio";

    const expectedVideoBytes = matchedVideoFmt ? getYtDlpFormatApproxSize(matchedVideoFmt) : 0;
    const expectedAudioBytes = matchedAudioFmt ? getYtDlpFormatApproxSize(matchedAudioFmt) : 0;
    if (
      expectedVideoBytes > 0 &&
      expectedAudioBytes > 0 &&
      expectedVideoBytes + expectedAudioBytes > maxCacheBytes
    ) {
      throw new Error(
        `Tier 3 combined tracks exceed maxCacheBytes (${expectedVideoBytes + expectedAudioBytes} > ${maxCacheBytes})`,
      );
    }

    const findReusableColdEntry = (
      fid: string,
      sourceRev: string | null,
      xtags: string | null,
      exactClen: number,
      mimeType: string,
    ): EphemeralFileEntry | null => {
      const legacyKey = deps.ephemeralStore.makeKey(videoId, fid);
      for (const entry of deps.ephemeralStore.findEntriesForVideo(videoId)) {
        const matchesFid =
          entry.meta?.formatId === fid || (!entry.meta?.formatId && entry.key === legacyKey);
        if (!matchesFid) continue;
        if (deps.diskWork.isDestinationClaimed(entry.filePath)) continue;
        // Require strict bidirectional match on sourceRev & xtags so tagged entries never
        // leak into untagged extractions and stale revisions are never reused.
        if ((entry.meta?.sourceRev ?? null) !== (sourceRev ?? null)) continue;
        if ((entry.meta?.xtags ?? null) !== (xtags ?? null)) continue;
        if (exactClen > 0) {
          const matchesClen =
            entry.meta?.sourceClen !== undefined
              ? entry.meta.sourceClen === exactClen
              : entry.size === exactClen;
          if (!matchesClen) continue;
        }
        // Verify cached file still has valid global DASH index; delete corrupt cache entries
        if (!hasValidGlobalMp4Sidx(entry.filePath) || !probeLocalFileDashRanges(entry.filePath, mimeType)) {
          deps.ephemeralStore.deleteByKey(entry.key);
          continue;
        }
        return entry;
      }
      return null;
    };

    const selectColdSlot = (
      fid: string,
      ext: string,
      sourceRev: string | null,
      xtags: string | null,
      exactClen: number,
      mimeType: string,
    ): ColdSlot => {
      const reusable = findReusableColdEntry(fid, sourceRev, xtags, exactClen, mimeType);
      if (reusable) {
        const releaseClaim = deps.diskWork.claimExistingDestination(reusable.filePath);
        const storeFormatId = path.basename(reusable.filePath, path.extname(reusable.filePath));
        return {
          wasCached: true,
          existingEntry: reusable,
          prevSize: reusable.size,
          storageFormatId: storeFormatId,
          outPath: reusable.filePath,
          storeKey: reusable.key,
          releaseClaim,
        };
      }
      // Always claim a strictly non-colliding path (checked against claims, retired paths,
      // registered entries, AND existing files on disk) so surviving revisions are never overwritten.
      const claimed = deps.diskWork.claimUniqueDestination(videoId, fid, ext);
      return { wasCached: false, existingEntry: null, prevSize: 0, ...claimed };
    };

    return await deps.coldTier3Semaphore.run(async () => {
      if (deps.diskWork.isStopped()) {
        throw new Error("Server shutting down");
      }

      const videoSlot = selectColdSlot(
        videoFid,
        "mp4",
        videoSourceRev,
        videoSourceXtags,
        expectedVideoExactClen,
        "video/mp4",
      );
      // The `finally` below releases both claims, but it is not armed yet: release the video
      // claim here if choosing the audio slot fails.
      let audioSlot: ColdSlot;
      try {
        audioSlot = selectColdSlot(
          audioFid,
          "m4a",
          audioSourceRev,
          audioSourceXtags,
          expectedAudioExactClen,
          "audio/mp4",
        );
      } catch (err) {
        videoSlot.releaseClaim();
        throw err;
      }

      const videoStoreKey = videoSlot.storeKey;
      const audioStoreKey = audioSlot.storeKey;
      const videoReserveKey = `${videoStoreKey}:w${deps.diskWork.nextWriterSeq()}`;
      const audioReserveKey = `${audioStoreKey}:w${deps.diskWork.nextWriterSeq()}`;

      deps.ephemeralStore.pin(videoStoreKey);
      deps.ephemeralStore.pin(audioStoreKey);

      // Download the exact selected format_id so advertised codec/resolution/fps match the file 1:1.
      // When ytInfo is unavailable, strictly constrain selectors to MP4/M4A <= maxH (never bare bestvideo/bestaudio).
      // Video comes first and is registered with its complete verified sidecar metadata before the
      // audio download starts, so an audio failure can never wipe the video's playback identity.
      const tracks: ColdTrack[] = [
        {
          kind: "video",
          mimeType: "video/mp4",
          fid: videoFid,
          slot: videoSlot,
          reserveKey: videoReserveKey,
          selector: matchedVideoFmt
            ? matchedVideoFmt.format_id
            : `bestvideo[height<=${maxH}][ext=mp4][vcodec^=avc1]/bestvideo[height<=${maxH}][ext=mp4]`,
          matchedFmt: matchedVideoFmt,
          expectedBytes: expectedVideoBytes,
          expectedExactClen: expectedVideoExactClen,
          sourceRev: videoSourceRev,
          sourceXtags: videoSourceXtags,
          rejectProbed: (probed) => {
            if (probed?.height && probed.height > maxH) {
              return `Tier 3 downloaded video height ${probed.height}p exceeds maxFormatHeight ${maxH}p`;
            }
            if (probed?.isAudio && !probed.isVideo) return "Tier 3 video download produced an audio-only track";
            return null;
          },
          downloaded: false,
        },
        {
          kind: "audio",
          mimeType: "audio/mp4",
          fid: audioFid,
          slot: audioSlot,
          reserveKey: audioReserveKey,
          selector: matchedAudioFmt
            ? matchedAudioFmt.format_id
            : `bestaudio[ext=m4a][acodec^=mp4a]/bestaudio[ext=mp4][acodec^=mp4a]/bestaudio[ext=m4a]/bestaudio[ext=mp4]`,
          matchedFmt: matchedAudioFmt,
          expectedBytes: expectedAudioBytes,
          expectedExactClen: expectedAudioExactClen,
          sourceRev: audioSourceRev,
          sourceXtags: audioSourceXtags,
          rejectProbed: (probed) =>
            probed?.isVideo && !probed.isAudio ? "Tier 3 audio download produced a video-only track" : null,
          downloaded: false,
        },
      ];

      try {
        // One loop body instead of a helper: an async helper would add a microtask layer to a
        // build that runs inside a shared in-flight promise, a semaphore and a disk job.
        const prepared = [];
        let registeredBytes = 0;
        for (const track of tracks) {
          const { slot, reserveKey } = track;
          // A cached entry counts as verified only when it stored the source identity it was
          // downloaded under; a fresh download is verified against the yt-dlp listing below.
          let sourceVerified =
            slot.wasCached &&
            Boolean(
              slot.existingEntry?.meta?.sourceRev ||
                slot.existingEntry?.meta?.xtags ||
                slot.existingEntry?.meta?.sourceClen !== undefined,
            );
          if (!slot.wasCached) {
            const budget = deps.ephemeralStore.getAvailableBudgetFor(reserveKey);
            if (track.expectedBytes > 0) {
              if (!deps.ephemeralStore.reserveBytes(reserveKey, track.expectedBytes)) {
                throw new Error(
                  `Tier 3 ${track.kind} track exceeds available ephemeral disk budget (${track.expectedBytes} > ${maxCacheBytes})`,
                );
              }
            } else if (budget <= 0) {
              throw new Error(`Insufficient ephemeral disk budget for Tier 3 ${track.kind} track`);
            }
            const dl = await downloadWithAuthFallback(deps, videoId, track.selector, slot.outPath, {
              preferAuth: ytInfoUsedAuth,
              maxBytes: Math.min(maxCacheBytes, budget),
              // reserveBytes replaces the key's amount: keep the up-front size until the file outgrows it
              onStagingBytes: (bytes) =>
                deps.ephemeralStore.reserveBytes(reserveKey, Math.max(track.expectedBytes, bytes)),
            });
            track.downloaded = true;
            if (deps.diskWork.isStopped()) throw new Error("Server shutting down");
            const actualRawSize = fs.statSync(slot.outPath).size;
            sourceVerified =
              Boolean(track.matchedFmt) &&
              dl.usedAuth === ytInfoUsedAuth &&
              (track.expectedExactClen === 0 || actualRawSize === track.expectedExactClen);
            if (!deps.ephemeralStore.reserveBytes(reserveKey, actualRawSize)) {
              throw new Error(
                `Tier 3 ${track.kind} track exceeds shared ephemeral disk budget (${actualRawSize} > ${maxCacheBytes})`,
              );
            }
          }
          const finalPath = await deps.ensureDashIndexedFile(
            slot.outPath,
            track.mimeType,
            reserveKey,
            slot.wasCached ? slot.prevSize : 0,
          );
          if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
            throw new Error("Server shutting down");
          }
          const size = fs.statSync(finalPath).size;
          deps.ephemeralStore.releaseReservation(reserveKey);
          const growth = slot.wasCached ? Math.max(0, size - slot.prevSize) : size;
          if (
            registeredBytes + size > maxCacheBytes ||
            growth > deps.ephemeralStore.getAvailableBudgetFor(reserveKey)
          ) {
            throw new Error(
              registeredBytes > 0
                ? `Tier 3 combined tracks exceed maxCacheBytes (${registeredBytes + size} > ${maxCacheBytes})`
                : `Tier 3 ${track.kind} track exceeds maxCacheBytes (${size} > ${maxCacheBytes})`,
            );
          }

          const ranges = hasValidGlobalMp4Sidx(finalPath)
            ? probeLocalFileDashRanges(finalPath, track.mimeType)
            : null;
          if (!ranges) {
            if (slot.wasCached) deps.ephemeralStore.deleteByKey(slot.storeKey);
            throw new Error(`Tier 3 downloaded ${track.kind} track lacks valid global DASH index ranges`);
          }
          const probed = probeMp4TrackMetadata(finalPath);
          const rejection = track.rejectProbed(probed);
          if (rejection) {
            if (slot.wasCached) deps.ephemeralStore.deleteByKey(slot.storeKey);
            throw new Error(rejection);
          }
          const dashRanges: DashRangeIdentity = deps.attachVerifiedLocalHashes(finalPath, {
            init: ranges.init,
            index: ranges.index,
          })!;
          const rev = computeRepresentationRev({ dashRanges });
          const effectiveSourceRev = sourceVerified ? track.sourceRev : null;
          const effectiveXtags = sourceVerified ? track.sourceXtags : null;
          const effectiveSourceClen =
            sourceVerified && track.expectedExactClen > 0 ? track.expectedExactClen : undefined;
          const entry =
            slot.wasCached &&
            slot.existingEntry &&
            size === slot.prevSize &&
            slot.existingEntry.meta?.layout === formatDashLayoutKey(dashRanges) &&
            slot.existingEntry.meta?.rev === rev &&
            slot.existingEntry.meta?.initHash === dashRanges.initHash &&
            slot.existingEntry.meta?.indexHash === dashRanges.indexHash
              ? slot.existingEntry
              : deps.ephemeralStore.register(videoId, slot.storageFormatId, finalPath, track.mimeType, {
                  formatId: track.fid,
                  layout: formatDashLayoutKey(dashRanges),
                  rev,
                  sourceRev: effectiveSourceRev,
                  ...(effectiveSourceClen !== undefined ? { sourceClen: effectiveSourceClen } : {}),
                  xtags: effectiveXtags,
                  initHash: dashRanges.initHash,
                  indexHash: dashRanges.indexHash,
                });
          registeredBytes += entry.size;
          prepared.push({ finalPath, entry, dashRanges, rev, probed, sourceVerified, effectiveSourceRev, effectiveXtags });
        }
        const {
          finalPath: finalVideoPath,
          entry: videoEntry,
          dashRanges: videoDashRanges,
          rev: videoRev,
          probed: probedVideo,
          effectiveSourceRev: effectiveVideoSourceRev,
          effectiveXtags: effectiveVideoXtags,
        } = prepared[0]!;
        const {
          finalPath: finalAudioPath,
          entry: audioEntry,
          dashRanges: audioDashRanges,
          rev: audioRev,
          probed: probedAudio,
          sourceVerified: audioSourceVerified,
          effectiveSourceRev: effectiveAudioSourceRev,
          effectiveXtags: effectiveAudioXtags,
        } = prepared[1]!;

        const resolvedDurationSec = Math.max(
          1,
          Math.round(
            probedVideo?.durationSec ||
              probedAudio?.durationSec ||
              ytInfo?.duration ||
              hints.durationSec ||
              durationSec,
          ),
        );

        // Cleanup ages files by last access. A reused track or the first download
        // can already be due for cleanup by the time the pair is ready.
        const resolvedAt = Date.now();
        videoEntry.lastAccessedAt = resolvedAt;
        audioEntry.lastAccessedAt = resolvedAt;
        const expiresAt = resolvedAt + deps.config.playback.ephemeralBuffer.ttlSeconds * 1000;
        const expireSec = Math.floor(expiresAt / 1000);
        const recordGen = deps.nextRecordGen();
        const targetsByFid = new Map<string, StreamTarget>();
        const adaptiveFormats: AdaptiveFormatOutput[] = [];

        const vItag = matchedVideoFmt
          ? parseNumericItag(matchedVideoFmt.format_id, matchedVideoFmt.url) || 137
          : 137;
        const aItag = matchedAudioFmt
          ? parseNumericItag(matchedAudioFmt.format_id, matchedAudioFmt.url) || 140
          : 140;

        const vWidth = Number(probedVideo?.width || matchedVideoFmt?.width || ytInfo?.width) || 1280;
        const vHeight = Math.min(
          Number(probedVideo?.height || matchedVideoFmt?.height || ytInfo?.height) || 720,
          maxH,
        );
        const vFps = Math.round(Number(matchedVideoFmt?.fps || ytInfo?.fps) || 30);
        const vCodec = probedVideo?.codec || matchedVideoFmt?.vcodec || "avc1.640028";
        const aCodec = probedAudio?.codec || matchedAudioFmt?.acodec || "mp4a.40.2";

        const videoTarget: StreamTargetLocal = {
          kind: "local",
          videoId,
          formatId: videoFid,
          itag: vItag,
          filePath: finalVideoPath,
          storeKey: videoStoreKey,
          mimeType: "video/mp4",
          size: videoEntry.size,
          dashRanges: videoDashRanges,
          rev: videoRev,
          xtags: effectiveVideoXtags,
          tier: 3,
        };
        targetsByFid.set(videoFid, videoTarget);

        adaptiveFormats.push({
          index: videoDashRanges.index,
          init: videoDashRanges.init,
          bitrate: String(Math.max(100_000, Math.round((videoEntry.size * 8) / resolvedDurationSec))),
          url: buildProxyPlaybackUrl({
            origin,
            videoId,
            formatId: videoFid,
            itag: vItag,
            durSec: resolvedDurationSec,
            expireSec,
            clen: videoEntry.size,
            layout: formatDashLayoutKey(videoDashRanges),
            rev: videoRev,
            xtags: effectiveVideoXtags,
          }),
          itag: String(vItag),
          type: `video/mp4; codecs="${vCodec}"`,
          clen: String(videoEntry.size),
          lmt: effectiveVideoSourceRev || "0",
          projectionType: "RECTANGULAR",
          container: "mp4",
          encoding: vCodec,
          size: `${vWidth}x${vHeight}`,
          fps: vFps,
          resolution: `${vHeight}p`,
          qualityLabel: vFps > 30 ? `${vHeight}p${vFps}` : `${vHeight}p`,
        });

        const audioTarget: StreamTargetLocal = {
          kind: "local",
          videoId,
          formatId: audioFid,
          itag: aItag,
          filePath: finalAudioPath,
          storeKey: audioStoreKey,
          mimeType: "audio/mp4",
          size: audioEntry.size,
          dashRanges: audioDashRanges,
          rev: audioRev,
          xtags: effectiveAudioXtags,
          tier: 3,
        };
        targetsByFid.set(audioFid, audioTarget);

        const audioMetadataVerified = audioSlot.wasCached
          ? Boolean(audioSlot.existingEntry?.meta?.sourceRev || audioSlot.existingEntry?.meta?.xtags)
          : audioSourceVerified;
        const audioMeta = audioMetadataVerified
          ? resolveAudioTrackMeta({
              language: matchedAudioFmt?.language,
              languagePreference: matchedAudioFmt?.language_preference,
              formatId: matchedAudioFmt?.format_id,
              formatNote: matchedAudioFmt?.format_note,
              xtags: effectiveAudioXtags,
              isDrc: matchedAudioFmt ? isYtDlpFormatDrc(matchedAudioFmt) : false,
            })
          : null;
        adaptiveFormats.push({
          index: audioDashRanges.index,
          init: audioDashRanges.init,
          bitrate: String(Math.max(32_000, Math.round((audioEntry.size * 8) / resolvedDurationSec))),
          url: buildProxyPlaybackUrl({
            origin,
            videoId,
            formatId: audioFid,
            itag: aItag,
            durSec: resolvedDurationSec,
            expireSec,
            clen: audioEntry.size,
            layout: formatDashLayoutKey(audioDashRanges),
            rev: audioRev,
            xtags: effectiveAudioXtags,
          }),
          itag: String(aItag),
          type: `audio/mp4; codecs="${aCodec}"`,
          clen: String(audioEntry.size),
          lmt: effectiveAudioSourceRev || "0",
          projectionType: "RECTANGULAR",
          container: "mp4",
          encoding: aCodec,
          audioQuality: "AUDIO_QUALITY_MEDIUM",
          audioSampleRate: String(matchedAudioFmt?.asr || 44100),
          audioChannels: Number(matchedAudioFmt?.audio_channels) || 2,
          ...(audioMeta?.language ? { language: audioMeta.language } : {}),
          ...(audioMeta?.audioTrackId ? { audioTrackId: audioMeta.audioTrackId } : {}),
          ...(audioMeta?.audioRoles ? { audioRoles: audioMeta.audioRoles } : {}),
          ...(audioMeta?.audioLabel ? { audioLabel: audioMeta.audioLabel } : {}),
          ...(audioMeta && (audioMeta.hasExplicitOriginal || audioMeta.isSourceDefault)
            ? { isDefaultAudio: true }
            : {}),
        });

        const captions = ytInfo ? collectCaptions(ytInfo, hints) : hints.captions;
        const payload = assembleInvidiousVideoPayload({
          videoId,
          origin,
          title: ytInfo?.title || hints.title || videoId,
          description: ytInfo?.description || hints.description || "",
          durationSec: resolvedDurationSec,
          author: ytInfo?.channel || ytInfo?.uploader || hints.author || "",
          authorId: ytInfo?.channel_id || hints.authorId || "",
          ytDlpVerifiedChannelId: ytInfo?.channel_is_verified === true ? ytInfo.channel_id : undefined,
          viewCount: Number(ytInfo?.view_count) || hints.viewCount || 0,
          likeCount: Number(ytInfo?.like_count) || hints.likeCount || 0,
          published: ytInfo
            ? parseUploadDateToUnixSec(ytInfo.upload_date, ytInfo.timestamp)
            : (hints.published ?? Math.floor(Date.now() / 1000)),
          subCountText:
            hints.subCountText ||
            (ytInfo?.channel_follower_count ? formatCompactCount(ytInfo.channel_follower_count) : ""),
          genre: ytInfo?.categories?.[0] || hints.genre || "",
          isFamilyFriendly: (ytInfo?.age_limit ?? 0) < 18 && hints.isFamilyFriendly,
          isListed: ytInfo ? ytInfo.availability !== "unlisted" : (hints.isListed ?? true),
          hints,
          adaptiveFormats,
          formatStreams: [],
          captions,
        });

        return {
          videoId,
          origin,
          tier: 3,
          resolvedBy: "ephemeral",
          resolvedAt,
          expiresAt,
          recordGen,
          payload,
          adaptiveFormats,
          durationSec: resolvedDurationSec,
          targetsByFid,
          captions,
          storyboards: hints.storyboards,
        };
      } catch (err) {
        // Clean up untracked files if one download failed mid-way
        for (const { downloaded, slot } of tracks) {
          if (downloaded && !deps.ephemeralStore.getByKey(slot.storeKey) && fs.existsSync(slot.outPath)) {
            try { fs.unlinkSync(slot.outPath); } catch { /* ignore */ }
          }
        }
        throw err;
      } finally {
        deps.ephemeralStore.releaseReservation(videoReserveKey);
        deps.ephemeralStore.releaseReservation(audioReserveKey);
        deps.ephemeralStore.unpin(videoStoreKey);
        deps.ephemeralStore.unpin(audioStoreKey);
        videoSlot.releaseClaim();
        audioSlot.releaseClaim();
      }
    });
  })());

  deps.coldTier3Inflight.set(inflightKey, work);
  try {
    return await work;
  } finally {
    if (deps.coldTier3Inflight.get(inflightKey) === work) {
      deps.coldTier3Inflight.delete(inflightKey);
    }
  }
}

export async function downloadWithAuthFallback(
  deps: DownloadWithAuthFallbackDeps,
  videoId: string,
  selector: string,
  outputPath: string,
  limits?: { preferAuth?: boolean; maxBytes?: number; onStagingBytes?: (bytes: number) => boolean },
): Promise<{ usedAuth: boolean }> {
  if (deps.diskWork.isStopped()) throw new Error("Server shutting down");
  const firstAuth = Boolean(limits?.preferAuth && deps.config.playback.authFallback.enabled);
  try {
    await deps.ytDlp.downloadFormat(videoId, selector, outputPath, {
      useAuth: firstAuth,
      maxBytes: limits?.maxBytes,
      onStagingBytes: limits?.onStagingBytes,
    });
    return { usedAuth: firstAuth };
  } catch (err) {
    const isBudgetErr = err instanceof BudgetExceededError;
    const isNonRetryableYtDlpErr =
      err instanceof YtDlpError &&
      (err.kind === "unavailable" ||
        (firstAuth && (err.kind === "members_only" || err.kind === "auth_required")));
    const secondAuth = !firstAuth;
    const canFallback =
      !deps.diskWork.isStopped() &&
      !isBudgetErr &&
      !isNonRetryableYtDlpErr &&
      (!secondAuth || deps.config.playback.authFallback.enabled);
    if (canFallback) {
      await deps.ytDlp.downloadFormat(videoId, selector, outputPath, {
        useAuth: secondAuth,
        maxBytes: limits?.maxBytes,
        onStagingBytes: limits?.onStagingBytes,
      });
      return { usedAuth: secondAuth };
    } else {
      throw err;
    }
  }
}
