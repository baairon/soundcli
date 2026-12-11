import { describe, it, expect } from "vitest";
import os from "node:os";
import path from "node:path";
import { buildCategories, categoryOf, parseTabRule, OTHER } from "../src/library/categories";
import type { Track } from "../src/library/types";

const lib = path.join(os.tmpdir(), "lib");

let n = 0;
function at(source: Track["source"], ...segs: string[]): Track {
  n++;
  return {
    id: `${source}:t${n}`,
    source,
    sourceTrackId: `t${n}`,
    title: `Song ${n}`,
    filePath: path.join(lib, ...segs),
    addedAt: new Date(2026, 0, n).toISOString(),
  };
}

describe("categoryOf", () => {
  it("follows the platform folder a file sits in", () => {
    expect(categoryOf(at("youtube", "YouTube", "Chill", "s.mp3"), lib)).toBe("youtube");
    // A YouTube download moved under SoundCloud/ shows as SoundCloud.
    expect(categoryOf(at("youtube", "SoundCloud", "Chill", "s.mp3"), lib)).toBe("soundcloud");
    expect(categoryOf(at("local", "spotify", "s.mp3"), lib)).toBe("spotify");
  });

  it("falls back to where the song was downloaded from", () => {
    expect(categoryOf(at("soundcloud", "DJ Sets", "s.mp3"), lib)).toBe("soundcloud");
    expect(categoryOf(at("youtube", "s.mp3"), lib)).toBe("youtube");
    expect(categoryOf(at("youtube", "SoundCloud", "s.mp3"), undefined)).toBe("youtube");
    const outside = { ...at("spotify", "x"), filePath: path.join(os.tmpdir(), "x", "s.mp3") };
    expect(categoryOf(outside, lib)).toBe("spotify");
  });

  it("files a pasted link under the platform its address names", () => {
    const pasted = (url: string) => ({ ...at("link", "Links", "s.m4a"), webpageUrl: url });
    expect(categoryOf(pasted("https://www.youtube.com/watch?v=abc"), lib)).toBe("youtube");
    expect(categoryOf(pasted("https://youtu.be/abc"), lib)).toBe("youtube");
    expect(categoryOf(pasted("https://soundcloud.com/lumen/night-drive"), lib)).toBe("soundcloud");
    expect(categoryOf(pasted("https://example.com/song"), lib)).toBe(OTHER);
  });

  it("gives a song added by hand no platform", () => {
    expect(categoryOf(at("local", "FLAC", "s.flac"), lib)).toBe(OTHER);
    expect(categoryOf(at("local", "s.mp3"), lib)).toBe(OTHER);
  });
});

describe("buildCategories", () => {
  const by = (t: Track, artist: string, title: string): Track => ({ ...t, artist, title });
  const tracks = [
    by(at("soundcloud", "SoundCloud", "aurora", "Likes", "a.m4a"), "lumen", "Night Drive"),
    by(at("youtube", "YouTube", "Chill", "b.m4a"), "Lumen Archives", "Glass Hours"),
    by(at("soundcloud", "SoundCloud", "aurora", "Likes", "c.m4a"), "lumenesque", "Salt Lines"),
    by(at("local", "FLAC", "Albums", "d.flac"), "Tidewater", "Zebra Tapes (live at the pier)"),
    by(at("local", "loose.mp3"), "Tidewater", "Loose"),
  ];

  it("shows only the platforms until a rule adds a tab", () => {
    const c = buildCategories(tracks, lib);
    expect(c.tabs).toEqual(["youtube", "soundcloud"]);
    expect(c.label("soundcloud")).toBe("SoundCloud");
    expect(c.count("soundcloud")).toBe(2);
    // Hand-added songs have no tab: they are under All only.
    expect(c.of(tracks[3]!)).toBe(OTHER);
    expect(c.count(OTHER)).toBe(2);
    expect(c.label(OTHER)).toBe("Other");
  });

  it("gathers several names into one tab, wherever the files sit", () => {
    const c = buildCategories(tracks, lib, [], ["Lumen=artist:lumen|lumen archives"]);
    expect(c.label(c.of(tracks[0]!))).toBe("Lumen");
    expect(c.of(tracks[1]!)).toBe(c.of(tracks[0]!));
    expect(c.count(c.of(tracks[0]!))).toBe(2);
    // A whole name has to match: one that only starts the same stays put.
    expect(c.of(tracks[2]!)).toBe("soundcloud");
    expect(c.tabs.map(c.label)).toEqual(["SoundCloud", "Lumen"]);
  });

  it("makes a tab of a folder and everything under it", () => {
    const c = buildCategories(tracks, lib, [], ["FLAC=folder:flac"]);
    expect(c.label(c.of(tracks[3]!))).toBe("FLAC");
    expect(c.of(tracks[4]!)).toBe(OTHER);
    const deep = buildCategories(tracks, lib, [], ["Mine=folder:SoundCloud/aurora"]);
    expect(deep.count(deep.of(tracks[0]!))).toBe(2);
  });

  it("matches a title with * for anything, and the first rule that fits wins", () => {
    const rules = ["Live=title:*live at*", "Lumen=artist:lumen*", "Never=artist:lumen"];
    const c = buildCategories(tracks, lib, ["Live"], rules);
    expect(c.label(c.of(tracks[3]!))).toBe("Live");
    expect(c.label(c.of(tracks[2]!))).toBe("Lumen");
    expect(c.label(c.of(tracks[0]!))).toBe("Lumen");
    // tabOrder puts the named tabs first, matched without case.
    expect(c.tabs.map(c.label)).toEqual(["Live", "Lumen"]);
  });
});

describe("parseTabRule", () => {
  it("reads a rule, and refuses what is not one", () => {
    expect(parseTabRule("Lumen = artist: lumen | aurora ")?.match.test("AURORA")).toBe(true);
    expect(parseTabRule("Odd=artist:a.b (c)")?.match.test("a.b (c)")).toBe(true);
    expect(parseTabRule("Odd=artist:a.b (c)")?.match.test("axb (c)")).toBe(false);
    expect(parseTabRule("FLAC=folder:FLAC\\Albums\\")?.match.test("flac/albums/2026")).toBe(true);
    expect(parseTabRule("FLAC=folder:FLAC")?.match.test("FLACs")).toBe(false);
    expect(parseTabRule("Lumen")).toBeNull();
    expect(parseTabRule("Lumen=genre:house")).toBeNull();
    expect(parseTabRule("Lumen=artist: | ")).toBeNull();
  });
});
