import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findDuplicates,
  foldersAbove,
  nameKey,
  indexAudioByBasename,
  ownerFolderOf,
  playlistFromPath,
  setFolderKey,
  titleFromFilename,
  trackSignature,
} from "../src/library/drift";
import type { Track } from "../src/library/types";

function track(over: Partial<Track>): Track {
  return {
    id: "youtube:x",
    source: "youtube",
    sourceTrackId: "x",
    title: "Ember",
    artist: "Lumen",
    filePath: "/nope.mp3",
    addedAt: "2024-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("trackSignature", () => {
  it("is case-insensitive", () => {
    expect(trackSignature({ artist: "Lumen", title: "Ember" })).toBe(
      trackSignature({ artist: "lumen", title: "ember" }),
    );
  });
  it("ignores the source (same song matches across platforms)", () => {
    const a = track({ source: "youtube" });
    const b = track({ source: "soundcloud" });
    expect(trackSignature(a)).toBe(trackSignature(b));
  });
  it("tells titles apart by their emoji", () => {
    expect(trackSignature({ artist: "Lumen", title: "Ember 🔥" })).not.toBe(
      trackSignature({ artist: "Lumen", title: "Ember" }),
    );
    expect(trackSignature({ artist: "Lumen", title: "🕷" })).not.toBe(
      trackSignature({ artist: "Lumen", title: "🏰" }),
    );
  });
  it("ignores what cannot be seen", () => {
    expect(
      trackSignature({ artist: "Lumen", title: "Em​ber 🕷️" }),
    ).toBe(trackSignature({ artist: "Lumen", title: "Ember 🕷" }));
  });
  it("distinguishes different songs", () => {
    expect(
      trackSignature({ artist: "Lumen", title: "Glass Harbor" }),
    ).not.toBe(trackSignature({ artist: "Lumen", title: "Ember" }));
  });
});

describe("nameKey", () => {
  it("needs both an artist and a title", () => {
    expect(nameKey({ title: "Intro" })).toBeUndefined();
    expect(nameKey({ artist: "Lumen", title: "​" })).toBeUndefined();
    expect(nameKey({ artist: "Lumen", title: "Intro" })).toBe(
      trackSignature({ artist: "Lumen", title: "Intro" }),
    );
  });
});

describe("findDuplicates", () => {
  it("groups one track indexed under two ids and ignores singletons", () => {
    const dupes = findDuplicates([
      track({ id: "youtube:lumen:a", sourceTrackId: "a", owner: "lumen" }),
      track({ id: "youtube:a", sourceTrackId: "a", owner: "lumen" }),
      track({ id: "youtube:c", sourceTrackId: "c" }),
    ]);
    expect(dupes).toHaveLength(1);
    expect(dupes[0]!.tracks).toHaveLength(2);
  });
  it("never groups two tracks that only share a name", () => {
    expect(
      findDuplicates([
        track({ id: "youtube:a", sourceTrackId: "a" }),
        track({ id: "youtube:b", sourceTrackId: "b" }),
        track({ id: "soundcloud:c", source: "soundcloud", sourceTrackId: "c" }),
      ]),
    ).toEqual([]);
  });
});

describe("playlistFromPath", () => {
  const lib = path.join(os.tmpdir(), "lib");
  const p = (...segs: string[]) => path.join(lib, ...segs);

  it("uses the immediate parent folder", () => {
    expect(playlistFromPath(p("My Mix", "song.mp3"), lib)).toBe("My Mix");
    expect(playlistFromPath(p("a", "Deep", "song.mp3"), lib)).toBe("Deep");
  });
  it("steps past the source root and its owner segment", () => {
    expect(playlistFromPath(p("YouTube", "Chill", "s.mp3"), lib)).toBe("Chill");
    expect(
      playlistFromPath(p("YouTube", "someone", "Chill", "s.mp3"), lib, "someone"),
    ).toBe("Chill");
  });
  it("treats the library root, source roots, and Singles as no playlist", () => {
    expect(playlistFromPath(p("song.mp3"), lib)).toBeUndefined();
    expect(playlistFromPath(p("YouTube", "song.mp3"), lib)).toBeUndefined();
    expect(
      playlistFromPath(p("YouTube", "Singles", "song.mp3"), lib),
    ).toBeUndefined();
  });
  it("leaves files outside the library alone", () => {
    expect(
      playlistFromPath(path.join(os.tmpdir(), "x", "song.mp3"), lib),
    ).toBeUndefined();
  });
});

describe("ownerFolderOf", () => {
  const lib = path.join(os.tmpdir(), "lib");
  const p = (...segs: string[]) => path.join(lib, ...segs);

  it("names the segment the download layout reserves for the owner", () => {
    expect(ownerFolderOf(p("SoundCloud", "lumen", "Liked Songs", "s.m4a"), lib)).toBe("lumen");
    expect(ownerFolderOf(p("SoundCloud", "lumen", "s.m4a"), lib)).toBe("lumen");
  });
  it("is undefined outside a source root or too shallow", () => {
    expect(ownerFolderOf(p("My Mix", "s.mp3"), lib)).toBeUndefined();
    expect(ownerFolderOf(p("SoundCloud", "s.mp3"), lib)).toBeUndefined();
    expect(ownerFolderOf(p("s.mp3"), lib)).toBeUndefined();
    expect(
      ownerFolderOf(path.join(os.tmpdir(), "x", "s.mp3"), lib),
    ).toBeUndefined();
  });
});

describe("foldersAbove", () => {
  const lib = path.join(os.tmpdir(), "lib");
  const p = (...segs: string[]) => path.join(lib, ...segs);

  it("lists the folders around a playlist's own folder, outermost first", () => {
    expect(foldersAbove(p("Zebra Tapes", "Albums", "Night Drive", "s.m4a"), lib)).toEqual([
      "Zebra Tapes",
      "Albums",
    ]);
    expect(foldersAbove(p("Zebra Tapes", "Night Drive", "s.m4a"), lib)).toEqual(["Zebra Tapes"]);
    expect(foldersAbove(p("DJ Sets", "s.mp3"), lib)).toEqual([]);
    expect(foldersAbove(p("s.mp3"), lib)).toEqual([]);
  });
  it("leaves out the platform and account folders of a download", () => {
    expect(foldersAbove(p("SoundCloud", "lumen", "Liked Songs", "s.m4a"), lib)).toEqual([]);
    expect(foldersAbove(p("YouTube", "Chill", "s.m4a"), lib)).toEqual([]);
  });
  it("is empty outside the library", () => {
    expect(foldersAbove(path.join(os.tmpdir(), "x", "y", "s.mp3"), lib)).toEqual([]);
    expect(foldersAbove(p("A", "B", "s.mp3"), undefined)).toEqual([]);
  });
});

describe("setFolderKey", () => {
  const lib = path.join(os.tmpdir(), "lib");
  const at = (...segs: string[]) =>
    track({ filePath: path.join(lib, ...segs) });

  it("groups by the containing folder, ignoring metadata", () => {
    const a = track({
      filePath: path.join(lib, "SoundCloud", "lumen", "Liked Songs", "a.m4a"),
      owner: "lumen",
    });
    const b = track({
      // Same folder, no owner, other source: still the same set.
      filePath: path.join(lib, "SoundCloud", "lumen", "Liked Songs", "b.opus"),
      source: "youtube",
    });
    expect(setFolderKey(a, lib)).toBe(setFolderKey(b, lib));
    expect(setFolderKey(a, lib)).not.toBe(
      setFolderKey(at("SoundCloud", "other", "Liked Songs", "c.m4a"), lib),
    );
  });
  it("folds case so Windows path variants agree", () => {
    expect(setFolderKey(at("Mix", "a.mp3"), lib)).toBe(
      setFolderKey(at("mix", "b.mp3"), lib),
    );
  });
  it("is undefined outside the library or without a library dir", () => {
    const outside = track({ filePath: path.join(os.tmpdir(), "x", "s.mp3") });
    expect(setFolderKey(outside, lib)).toBeUndefined();
    expect(setFolderKey(at("Mix", "a.mp3"), undefined)).toBeUndefined();
  });
});

describe("titleFromFilename", () => {
  it("splits 'Artist - Title' the way downloads write it", () => {
    expect(titleFromFilename("Lumen - Ember.mp3")).toEqual({
      title: "Ember",
      artist: "Lumen",
    });
  });
  it("keeps later separators inside the title", () => {
    expect(titleFromFilename("A - B - C.opus")).toEqual({
      title: "B - C",
      artist: "A",
    });
  });
  it("falls back to the whole stem", () => {
    expect(titleFromFilename("ambient loop.flac")).toEqual({
      title: "ambient loop",
    });
  });
});

describe("indexAudioByBasename", () => {
  it("groups nested audio by basename and skips non-audio files", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-scan-"));
    await fs.mkdir(path.join(dir, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(dir, "a", "song.mp3"), "x");
    await fs.writeFile(path.join(dir, "a", "b", "song.mp3"), "x");
    await fs.writeFile(path.join(dir, "a", "cover.jpg"), "x");
    await fs.writeFile(path.join(dir, "a", "notes.json"), "x");

    const map = await indexAudioByBasename(dir);
    expect(map.get("song.mp3")?.length).toBe(2);
    expect(map.has("cover.jpg")).toBe(false);
    expect(map.has("notes.json")).toBe(false);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("skips the '._' twin a Mac writes beside each file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-scan-"));
    await fs.mkdir(path.join(dir, "__MACOSX", "a"), { recursive: true });
    await fs.writeFile(path.join(dir, "a.mp3"), "x");
    await fs.writeFile(path.join(dir, "._a.mp3"), "x");
    await fs.writeFile(path.join(dir, "__MACOSX", "a", "._a.mp3"), "x");

    const map = await indexAudioByBasename(dir);
    expect([...map.entries()]).toEqual([["a.mp3", [path.join(dir, "a.mp3")]]]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("returns an empty map for a missing directory", async () => {
    const map = await indexAudioByBasename(
      path.join(os.tmpdir(), "soundcli-does-not-exist-zzz"),
    );
    expect(map.size).toBe(0);
  });
});
