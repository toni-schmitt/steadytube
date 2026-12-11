import { describe, expect, test } from "bun:test";
import { mapSearchFilters } from "../src/routes/browse.ts";

describe("Invidious search filters", () => {
  test("mapSearchFilters translates Invidious query params to youtubei.js v18 SearchFilters", () => {
    expect(
      mapSearchFilters(
        new URL(
          "http://127.0.0.1:8787/api/v1/search?q=theo&type=channel&sort_by=view_count&date=week&duration=long&features=4k,hd,live",
        ),
      ),
    ).toEqual({
      prioritize: "popularity",
      upload_date: "week",
      duration: "over_twenty_mins",
      type: "channel",
      features: ["4k", "hd", "live"],
    });

    expect(
      mapSearchFilters(
        new URL(
          "http://127.0.0.1:8787/api/v1/search?q=theo&type=shorts&duration=short&sort_by=relevance",
        ),
      ),
    ).toEqual({
      prioritize: "relevance",
      duration: "under_three_mins",
      type: "shorts",
    });

    expect(
      mapSearchFilters(new URL("http://127.0.0.1:8787/api/v1/search?q=theo&type=all&duration=all")),
    ).toEqual({});

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=cc"),
      ),
    ).toEqual({
      features: ["creative_commons"],
    });

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=subtitles"),
      ),
    ).toEqual({
      features: ["subtitles"],
    });

    expect(
      mapSearchFilters(
        new URL("http://127.0.0.1:8787/api/v1/search?q=theo&features=live,commons,livestream,fourk"),
      ),
    ).toEqual({
      features: ["4k", "creative_commons", "live"],
    });

    expect(
      mapSearchFilters(new URL("http://127.0.0.1:8787/api/v1/search?q=theo&sort=views")),
    ).toEqual({
      prioritize: "popularity",
    });
  });
});
