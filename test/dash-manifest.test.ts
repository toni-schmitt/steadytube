import { describe, expect, test } from "bun:test";
import { buildProxyPlaybackUrl, buildStaticDashMpdXml } from "../src/innertube/mappers.ts";

describe("DASH manifest and playback URL builders", () => {
  test("buildProxyPlaybackUrl includes dur, expire, clen, itag, fid, v, and xtags required by FreeTube Vq()", () => {
    const urlStr = buildProxyPlaybackUrl({
      origin: "http://127.0.0.1:8787",
      videoId: "dQw4w9WgXcQ",
      formatId: "140-drc",
      itag: 140,
      durSec: 212.5,
      expireSec: 1800000000,
      clen: 3456789,
      xtags: "acont=original:drc=1:lang=en",
    });

    const u = new URL(urlStr);
    expect(u.origin).toBe("http://127.0.0.1:8787");
    expect(u.pathname).toBe("/videoplayback");
    expect(u.searchParams.get("v")).toBe("dQw4w9WgXcQ");
    expect(u.searchParams.get("fid")).toBe("140-drc");
    expect(u.searchParams.get("itag")).toBe("140");
    expect(u.searchParams.get("dur")).toBe("212.500");
    expect(u.searchParams.get("expire")).toBe("1800000000");
    expect(u.searchParams.get("clen")).toBe("3456789");
    expect(u.searchParams.get("xtags")).toBe("acont=original:drc=1:lang=en");
  });

  test("buildStaticDashMpdXml emits valid MPD with SegmentBase init/index ranges", () => {
    const xml = buildStaticDashMpdXml(120, [
      {
        index: "741-1500",
        init: "0-740",
        bitrate: "2500000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=137&itag=137&dur=120.000&expire=1900000000",
        itag: "137",
        type: 'video/mp4; codecs="avc1.640028"',
        clen: "10000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "avc1.640028",
        size: "1920x1080",
        fps: 30,
        qualityLabel: "1080p",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140&itag=140&dur=120.000&expire=1900000000",
        itag: "140",
        type: 'audio/mp4; codecs="mp4a.40.2"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "mp4a.40.2",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "44100",
        audioChannels: 2,
      },
    ]);

    expect(xml).toContain('mediaPresentationDuration="PT120.000S"');
    expect(xml).toContain('indexRange="741-1500"');
    expect(xml).toContain('<Initialization range="0-740"/>');
    expect(xml).toContain('width="1920" height="1080"');
    expect(xml).toContain('value="2"');
    expect(xml).not.toContain(' lang="');
  });

  test("buildStaticDashMpdXml separates audio AdaptationSets by language and keeps same-language bitrates together", () => {
    const xml = buildStaticDashMpdXml(120, [
      {
        index: "741-1500",
        init: "0-740",
        bitrate: "2500000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=137&itag=137",
        itag: "137",
        type: 'video/mp4; codecs="avc1.640028"',
        clen: "10000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "mp4",
        encoding: "avc1.640028",
        size: "1920x1080",
        fps: 30,
        qualityLabel: "1080p",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=251-en-US&itag=251",
        itag: "251",
        type: 'audio/webm; codecs="opus"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "en-US",
      },
      {
        index: "501-900",
        init: "0-500",
        bitrate: "50000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=249-en-us&itag=249",
        itag: "249",
        type: 'audio/webm; codecs="opus"',
        clen: "500000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_LOW",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "en-us",
      },
      {
        index: "601-1000",
        init: "0-600",
        bitrate: "128000",
        url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=251-es&itag=251",
        itag: "251",
        type: 'audio/webm; codecs="opus"',
        clen: "1000000",
        lmt: "0",
        projectionType: "RECTANGULAR",
        container: "webm",
        encoding: "opus",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
        audioSampleRate: "48000",
        audioChannels: 2,
        language: "es",
      },
    ]);

    const adaptationSets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(adaptationSets.length).toBe(3);

    const videoSet = adaptationSets[0]!;
    expect(videoSet[1]).toContain('mimeType="video/mp4"');
    expect(videoSet[1]).not.toContain("lang=");

    const enSet = adaptationSets[1]!;
    expect(enSet[1]).toContain('mimeType="audio/webm"');
    expect(enSet[1]).toContain('lang="en-US"');
    expect(enSet[2]).toContain("fid=251-en-US");
    expect(enSet[2]).toContain("fid=249-en-us");
    expect(enSet[2]).not.toContain("fid=251-es");

    const esSet = adaptationSets[2]!;
    expect(esSet[1]).toContain('mimeType="audio/webm"');
    expect(esSet[1]).toContain('lang="es"');
    expect(esSet[2]).toContain("fid=251-es");
    expect(esSet[2]).not.toContain("fid=251-en-US");

    const repIds = [...xml.matchAll(/<Representation\s+id="([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(repIds).size).toBe(repIds.length);
  });

  test("buildStaticDashMpdXml separates same-language audio variants (original, descriptive, DRC, VB) and emits DASH Roles", () => {
    const baseAudio = {
      index: "601-1000",
      init: "0-600",
      bitrate: "128000",
      itag: "251",
      type: 'audio/webm; codecs="opus"',
      clen: "1000000",
      lmt: "0",
      projectionType: "RECTANGULAR",
      container: "webm",
      encoding: "opus",
      audioQuality: "AUDIO_QUALITY_MEDIUM",
      audioSampleRate: "48000",
      audioChannels: 2,
      language: "en-US",
    };

    const xml = buildStaticDashMpdXml(120, [
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=orig-hi", audioTrackId: "en-US.4" },
      { ...baseAudio, itag: "249", bitrate: "50000", url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=orig-lo", audioTrackId: "en-US.4" },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=desc", audioTrackId: "en-US.2", audioRoles: ["description"] },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=drc", audioTrackId: "en-US.4:drc", audioRoles: ["enhanced-audio-intelligibility"], audioLabel: "Stable Volume" },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=vb", audioTrackId: "en-US.4:vb", audioRoles: ["enhanced-audio-intelligibility"], audioLabel: "Voice Boost" },
    ]);

    const sets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(sets.length).toBe(4);
    expect(sets[0]![1]).toContain('lang="en-US"');
    expect(sets[0]![2]).toContain("fid=orig-hi");
    expect(sets[0]![2]).toContain("fid=orig-lo");
    expect(sets[0]![2]).not.toContain("fid=desc");
    expect(sets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>');
    expect(sets[1]![2]).toContain("fid=desc");
    expect(sets[1]![2]!.indexOf("<Role")).toBeLessThan(sets[1]![2]!.indexOf("<Representation"));
    expect(sets[2]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
    expect(sets[2]![2]).toContain("<Label>Stable Volume</Label>");
    expect(sets[2]![2]!.indexOf("<Label>")).toBeLessThan(sets[2]![2]!.indexOf("<Role"));
    expect(sets[2]![2]!.indexOf("<Role")).toBeLessThan(sets[2]![2]!.indexOf("<Representation"));
    expect(sets[2]![2]).toContain("fid=drc");
    expect(sets[2]![2]).not.toContain("fid=vb");
    expect(sets[3]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
    expect(sets[3]![2]).toContain("<Label>Voice Boost</Label>");
    expect(sets[3]![2]).toContain("fid=vb");
  });

  test("buildStaticDashMpdXml emits default/original audio AdaptationSet first with Role=main", () => {
    const baseAudio = {
      index: "601-1000",
      init: "0-600",
      bitrate: "128000",
      itag: "140",
      type: 'audio/mp4; codecs="mp4a.40.2"',
      clen: "1000000",
      lmt: "0",
      projectionType: "RECTANGULAR",
      container: "mp4",
      encoding: "mp4a.40.2",
      audioQuality: "AUDIO_QUALITY_MEDIUM",
      audioSampleRate: "44100",
      audioChannels: 2,
    };

    const xml = buildStaticDashMpdXml(120, [
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140-fr", language: "fr", audioRoles: ["dub"] },
      { ...baseAudio, url: "http://127.0.0.1:8787/videoplayback?v=abc&fid=140-en", language: "en", isDefaultAudio: true },
    ]);

    const sets = [...xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
    expect(sets.length).toBe(2);
    expect(sets[0]![1]).toContain('lang="en"');
    expect(sets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
    expect(sets[0]![2]).toContain("fid=140-en");
    expect(sets[1]![1]).toContain('lang="fr"');
    expect(sets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>');
    expect(sets[1]![2]).toContain("fid=140-fr");
  });

  test("buildStaticDashMpdXml escapes BaseURL, gives each video MIME type its own AdaptationSet and omits missing codec and size", () => {
    const video = (itag: string, type: string, size?: string) => ({
      index: "741-1500",
      init: "0-740",
      bitrate: "1000000",
      url: `http://127.0.0.1:8787/videoplayback?v=abc&itag=${itag}`,
      itag,
      type,
      clen: "5000000",
      lmt: "0",
      projectionType: "RECTANGULAR",
      container: type.includes("webm") ? "webm" : "mp4",
      encoding: "",
      ...(size ? { size } : {}),
    });
    const xml = buildStaticDashMpdXml(60, [
      video("137", 'video/mp4; codecs="avc1.640028"', "1920x1080"),
      video("248", 'video/webm; codecs="vp9"', "1920x1080"),
      video("136", "video/mp4"),
    ]);

    expect(xml).toContain("<BaseURL>http://127.0.0.1:8787/videoplayback?v=abc&amp;itag=137</BaseURL>");
    const sets = [...xml.matchAll(/<AdaptationSet [^>]*mimeType="([^"]+)"[^>]*>([\s\S]*?)<\/AdaptationSet>/g)].map(
      (set) => [set[1], [...set[2]!.matchAll(/<Representation id="([^"]+)"/g)].map((r) => r[1])],
    );
    expect(sets).toEqual([
      ["video/mp4", ["137-0", "136-1"]],
      ["video/webm", ["248-2"]],
    ]);
    expect(xml).toContain('<Representation id="136-1" codecs="" bandwidth="1000000"><BaseURL>');
  });
});
