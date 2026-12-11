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
import { YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "./ytdlp.ts";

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
    const useAuth = deps.config.playback.authFallback.enabled;

    // Fetch metadata if possible and record which auth mode succeeded so downloads match selection
    let ytInfo: YtDlpVideoInfo | null = null;
    let ytInfoUsedAuth = false;
    try {
      ytInfo = await deps.ytDlp.extractVideoInfo(videoId, { useAuth });
      ytInfoUsedAuth = useAuth;
    } catch {
      try {
        if (useAuth) {
          ytInfo = await deps.ytDlp.extractVideoInfo(videoId, { useAuth: false });
          ytInfoUsedAuth = false;
        }
      } catch {
        ytInfo = null;
      }
    }

    const durationSec = Math.max(1, Math.round(ytInfo?.duration || 60));
    const expireSec = Math.floor(Date.now() / 1000) + deps.config.playback.ephemeralBuffer.ttlSeconds;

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
    ) => {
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
      const claimed = deps.diskWork.claimUniqueDestination(videoId, fid, ext, false);
      return {
        wasCached: false,
        existingEntry: null as EphemeralFileEntry | null,
        prevSize: 0,
        ...claimed,
      };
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
      let audioSlot: ReturnType<typeof selectColdSlot>;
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

      const videoStoreFormatId = videoSlot.storageFormatId;
      const videoPath = videoSlot.outPath;
      const videoStoreKey = videoSlot.storeKey;
      const audioStoreFormatId = audioSlot.storageFormatId;
      const audioPath = audioSlot.outPath;
      const audioStoreKey = audioSlot.storeKey;
      const videoReserveKey = `${videoStoreKey}:w${deps.diskWork.nextWriterSeq()}`;
      const audioReserveKey = `${audioStoreKey}:w${deps.diskWork.nextWriterSeq()}`;

      deps.ephemeralStore.pin(videoStoreKey);
      deps.ephemeralStore.pin(audioStoreKey);

      let downloadedVideo = false;
      let downloadedAudio = false;
      try {
        // Download the exact selected format_id so advertised codec/resolution/fps match the file 1:1.
        // When ytInfo is unavailable, strictly constrain selectors to MP4/M4A <= maxH (never bare bestvideo/bestaudio).
        const videoSelector = matchedVideoFmt
          ? matchedVideoFmt.format_id
          : `bestvideo[height<=${maxH}][ext=mp4][vcodec^=avc1]/bestvideo[height<=${maxH}][ext=mp4]`;
        const audioSelector = matchedAudioFmt
          ? matchedAudioFmt.format_id
          : `bestaudio[ext=m4a][acodec^=mp4a]/bestaudio[ext=mp4][acodec^=mp4a]/bestaudio[ext=m4a]/bestaudio[ext=mp4]`;

        let videoSourceVerified = videoSlot.wasCached;
        if (!videoSlot.wasCached) {
          const videoBudget = deps.ephemeralStore.getAvailableBudgetFor(videoReserveKey);
          if (expectedVideoBytes > 0) {
            if (!deps.ephemeralStore.reserveBytes(videoReserveKey, expectedVideoBytes)) {
              throw new Error(
                `Tier 3 video track exceeds available ephemeral disk budget (${expectedVideoBytes} > ${maxCacheBytes})`,
              );
            }
          } else if (videoBudget <= 0) {
            throw new Error("Insufficient ephemeral disk budget for Tier 3 video track");
          }
          const videoDl = await downloadWithAuthFallback(deps, videoId, videoSelector, videoPath, {
            preferAuth: ytInfoUsedAuth,
            maxBytes: Math.min(maxCacheBytes, videoBudget),
            // reserveBytes replaces the key's amount: keep the up-front size until the file outgrows it
            onStagingBytes: (bytes) =>
              deps.ephemeralStore.reserveBytes(videoReserveKey, Math.max(expectedVideoBytes, bytes)),
          });
          downloadedVideo = true;
          if (deps.diskWork.isStopped()) throw new Error("Server shutting down");
          const actualRawVideoSize = fs.statSync(videoPath).size;
          videoSourceVerified =
            Boolean(matchedVideoFmt) &&
            videoDl.usedAuth === ytInfoUsedAuth &&
            (expectedVideoExactClen === 0 || actualRawVideoSize === expectedVideoExactClen);
          if (!deps.ephemeralStore.reserveBytes(videoReserveKey, actualRawVideoSize)) {
            throw new Error(
              `Tier 3 video track exceeds shared ephemeral disk budget (${actualRawVideoSize} > ${maxCacheBytes})`,
            );
          }
        }
        const finalVideoPath = await deps.ensureDashIndexedFile(
          videoPath,
          "video/mp4",
          videoReserveKey,
          videoSlot.wasCached ? videoSlot.prevSize : 0,
        );
        if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
          throw new Error("Server shutting down");
        }
        const videoSize = fs.statSync(finalVideoPath).size;
        deps.ephemeralStore.releaseReservation(videoReserveKey);
        const videoGrowth = videoSlot.wasCached ? Math.max(0, videoSize - videoSlot.prevSize) : videoSize;
        if (videoSize > maxCacheBytes || videoGrowth > deps.ephemeralStore.getAvailableBudgetFor(videoReserveKey)) {
          throw new Error(
            `Tier 3 video track exceeds maxCacheBytes (${videoSize} > ${maxCacheBytes})`,
          );
        }

        // Validate, probe, and register the video track with its COMPLETE verified sidecar metadata
        // BEFORE awaiting audio so a subsequent audio failure can NEVER wipe the video's playback identity!
        const videoRanges = hasValidGlobalMp4Sidx(finalVideoPath)
          ? probeLocalFileDashRanges(finalVideoPath, "video/mp4")
          : null;
        if (!videoRanges) {
          if (videoSlot.wasCached) deps.ephemeralStore.deleteByKey(videoStoreKey);
          throw new Error("Tier 3 downloaded video track lacks valid global DASH index ranges");
        }
        const probedVideo = probeMp4TrackMetadata(finalVideoPath);
        if (probedVideo?.height && probedVideo.height > maxH) {
          if (videoSlot.wasCached) deps.ephemeralStore.deleteByKey(videoStoreKey);
          throw new Error(
            `Tier 3 downloaded video height ${probedVideo.height}p exceeds maxFormatHeight ${maxH}p`,
          );
        }
        if (probedVideo?.isAudio && !probedVideo.isVideo) {
          if (videoSlot.wasCached) deps.ephemeralStore.deleteByKey(videoStoreKey);
          throw new Error("Tier 3 video download produced an audio-only track");
        }
        const videoDashRanges: DashRangeIdentity = deps.attachVerifiedLocalHashes(finalVideoPath, {
          init: videoRanges.init,
          index: videoRanges.index,
        })!;
        const videoRev = computeRepresentationRev({ dashRanges: videoDashRanges });
        const effectiveVideoSourceRev = videoSourceVerified ? videoSourceRev : null;
        const effectiveVideoXtags = videoSourceVerified ? videoSourceXtags : null;
        const effectiveVideoSourceClen =
          videoSourceVerified && expectedVideoExactClen > 0 ? expectedVideoExactClen : undefined;
        const videoEntry =
          videoSlot.wasCached &&
          videoSlot.existingEntry &&
          videoSize === videoSlot.prevSize &&
          videoSlot.existingEntry.meta?.layout === formatDashLayoutKey(videoDashRanges) &&
          videoSlot.existingEntry.meta?.rev === videoRev &&
          videoSlot.existingEntry.meta?.initHash === videoDashRanges.initHash &&
          videoSlot.existingEntry.meta?.indexHash === videoDashRanges.indexHash
            ? videoSlot.existingEntry
            : deps.ephemeralStore.register(videoId, videoStoreFormatId, finalVideoPath, "video/mp4", {
                formatId: videoFid,
                layout: formatDashLayoutKey(videoDashRanges),
                rev: videoRev,
                sourceRev: effectiveVideoSourceRev,
                ...(effectiveVideoSourceClen !== undefined ? { sourceClen: effectiveVideoSourceClen } : {}),
                xtags: effectiveVideoXtags,
                initHash: videoDashRanges.initHash,
                indexHash: videoDashRanges.indexHash,
              });

        let audioSourceVerified =
          audioSlot.wasCached &&
          Boolean(
            audioSlot.existingEntry?.meta?.sourceRev ||
              audioSlot.existingEntry?.meta?.xtags ||
              audioSlot.existingEntry?.meta?.sourceClen !== undefined,
          );
        if (!audioSlot.wasCached) {
          const audioBudget = deps.ephemeralStore.getAvailableBudgetFor(audioReserveKey);
          if (expectedAudioBytes > 0) {
            if (!deps.ephemeralStore.reserveBytes(audioReserveKey, expectedAudioBytes)) {
              throw new Error(
                `Tier 3 audio track exceeds available ephemeral disk budget (${expectedAudioBytes} > ${maxCacheBytes})`,
              );
            }
          } else if (audioBudget <= 0) {
            throw new Error("Insufficient ephemeral disk budget for Tier 3 audio track");
          }
          const audioDl = await downloadWithAuthFallback(deps, videoId, audioSelector, audioPath, {
            preferAuth: ytInfoUsedAuth,
            maxBytes: Math.min(maxCacheBytes, audioBudget),
            onStagingBytes: (bytes) =>
              deps.ephemeralStore.reserveBytes(audioReserveKey, Math.max(expectedAudioBytes, bytes)),
          });
          downloadedAudio = true;
          if (deps.diskWork.isStopped()) throw new Error("Server shutting down");
          const actualRawAudioSize = fs.statSync(audioPath).size;
          audioSourceVerified =
            Boolean(matchedAudioFmt) &&
            audioDl.usedAuth === ytInfoUsedAuth &&
            (expectedAudioExactClen === 0 || actualRawAudioSize === expectedAudioExactClen);
          if (!deps.ephemeralStore.reserveBytes(audioReserveKey, actualRawAudioSize)) {
            throw new Error(
              `Tier 3 audio track exceeds shared ephemeral disk budget (${actualRawAudioSize} > ${maxCacheBytes})`,
            );
          }
        }
        const finalAudioPath = await deps.ensureDashIndexedFile(
          audioPath,
          "audio/mp4",
          audioReserveKey,
          audioSlot.wasCached ? audioSlot.prevSize : 0,
        );
        if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
          throw new Error("Server shutting down");
        }
        const audioSize = fs.statSync(finalAudioPath).size;
        deps.ephemeralStore.releaseReservation(audioReserveKey);
        const audioGrowth = audioSlot.wasCached ? Math.max(0, audioSize - audioSlot.prevSize) : audioSize;
        if (
          videoEntry.size + audioSize > maxCacheBytes ||
          audioGrowth > deps.ephemeralStore.getAvailableBudgetFor(audioReserveKey)
        ) {
          throw new Error(
            `Tier 3 combined tracks exceed maxCacheBytes (${videoEntry.size + audioSize} > ${maxCacheBytes})`,
          );
        }

        const audioRanges = hasValidGlobalMp4Sidx(finalAudioPath)
          ? probeLocalFileDashRanges(finalAudioPath, "audio/mp4")
          : null;
        if (!audioRanges) {
          if (audioSlot.wasCached) deps.ephemeralStore.deleteByKey(audioStoreKey);
          throw new Error("Tier 3 downloaded audio track lacks valid global DASH index ranges");
        }
        const probedAudio = probeMp4TrackMetadata(finalAudioPath);
        if (probedAudio?.isVideo && !probedAudio.isAudio) {
          if (audioSlot.wasCached) deps.ephemeralStore.deleteByKey(audioStoreKey);
          throw new Error("Tier 3 audio download produced a video-only track");
        }
        const audioDashRanges: DashRangeIdentity = deps.attachVerifiedLocalHashes(finalAudioPath, {
          init: audioRanges.init,
          index: audioRanges.index,
        })!;
        const audioRev = computeRepresentationRev({ dashRanges: audioDashRanges });
        const effectiveAudioSourceRev = audioSourceVerified ? audioSourceRev : null;
        const effectiveAudioXtags = audioSourceVerified ? audioSourceXtags : null;
        const effectiveAudioSourceClen =
          audioSourceVerified && expectedAudioExactClen > 0 ? expectedAudioExactClen : undefined;
        const audioEntry =
          audioSlot.wasCached &&
          audioSlot.existingEntry &&
          audioSize === audioSlot.prevSize &&
          audioSlot.existingEntry.meta?.layout === formatDashLayoutKey(audioDashRanges) &&
          audioSlot.existingEntry.meta?.rev === audioRev &&
          audioSlot.existingEntry.meta?.initHash === audioDashRanges.initHash &&
          audioSlot.existingEntry.meta?.indexHash === audioDashRanges.indexHash
            ? audioSlot.existingEntry
            : deps.ephemeralStore.register(videoId, audioStoreFormatId, finalAudioPath, "audio/mp4", {
                formatId: audioFid,
                layout: formatDashLayoutKey(audioDashRanges),
                rev: audioRev,
                sourceRev: effectiveAudioSourceRev,
                ...(effectiveAudioSourceClen !== undefined ? { sourceClen: effectiveAudioSourceClen } : {}),
                xtags: effectiveAudioXtags,
                initHash: audioDashRanges.initHash,
                indexHash: audioDashRanges.indexHash,
              });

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

        const recordGen = deps.nextRecordGen();
        const targetsByFid = new Map<string, StreamTarget>();
        const targetsByItag = new Map<number, StreamTarget>();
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
        targetsByItag.set(vItag, videoTarget);

        adaptiveFormats.push({
          index: videoRanges.index,
          init: videoRanges.init,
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
        targetsByItag.set(aItag, audioTarget);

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
          index: audioRanges.index,
          init: audioRanges.init,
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
          resolvedAt: Date.now(),
          expiresAt: expireSec * 1000,
          recordGen,
          payload,
          adaptiveFormats,
          durationSec: resolvedDurationSec,
          targetsByFid,
          targetsByItag,
          captions,
          storyboards: hints.storyboards,
        };
      } catch (err) {
        // Clean up untracked files if one download failed mid-way
        if (downloadedVideo && !deps.ephemeralStore.getByKey(videoStoreKey) && fs.existsSync(videoPath)) {
          try { fs.unlinkSync(videoPath); } catch { /* ignore */ }
        }
        if (downloadedAudio && !deps.ephemeralStore.getByKey(audioStoreKey) && fs.existsSync(audioPath)) {
          try { fs.unlinkSync(audioPath); } catch { /* ignore */ }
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
    const isBudgetErr = err instanceof Error && err.name === "BudgetExceededError";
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
