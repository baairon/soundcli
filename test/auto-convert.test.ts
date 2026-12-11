import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// Stands in for ffmpeg; the rules about which files are due stay real.
const convertMock = vi.fn();
vi.mock("../src/library/convert", async (original) => ({
  ...(await original<typeof import("../src/library/convert")>()),
  convertLibrary: (...args: unknown[]) => convertMock(...args),
}));

import {
  autoConvertAdded,
  converting,
  dueForConversion,
  parseRule,
} from "../src/library/auto-convert";
import { needsConversion, targetPath, type Recipe } from "../src/library/convert";
import { reconcileLibrary } from "../src/library/reconcile";
import { defaultConfig, type Config } from "../src/config/config";
import type { Library } from "../src/library/library";
import type { Track } from "../src/library/types";

type ConvertOpts = { onConverted?: (t: Track) => Promise<void> };

let dir: string;
let config: Config;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-auto-"));
  config = { ...defaultConfig, libraryDir: dir, audioFormat: "m4a", convertRules: ["mp3"] };
  // Writes the target and removes the original, as a real run does.
  convertMock.mockReset();
  convertMock.mockImplementation(async (tracks: Track[], to: Recipe, opts: ConvertOpts) => {
    const changed: Track[] = [];
    for (const t of tracks) {
      const target = targetPath(t.filePath, to.ext);
      await fs.writeFile(target, "converted");
      await fs.rm(t.filePath, { force: true });
      changed.push({ ...t, filePath: target });
      await opts.onConverted?.(changed.at(-1)!);
    }
    return {
      result: { converted: changed.length, failed: [], stopped: false, missingEncoder: false },
      changed,
    };
  });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function fakeLibrary(tracks: Track[] = []): Library {
  const map = new Map(tracks.map((t) => [t.id, t]));
  return {
    all: () => [...map.values()],
    get: (id: string) => map.get(id),
    has: (id: string) => map.has(id),
    remove: async (id: string) => {
      map.delete(id);
    },
    upsert: async (t: Track) => {
      map.set(t.id, t);
    },
    upsertMany: async (ts: Track[]) => {
      for (const t of ts) map.set(t.id, t);
    },
  } as unknown as Library;
}

function local(...segs: string[]): Track {
  const rel = path.join(...segs);
  return {
    id: `local:${rel}`,
    source: "local",
    sourceTrackId: rel,
    title: path.basename(rel),
    filePath: path.join(dir, rel),
    addedAt: "2026-01-01T00:00:00.000Z",
    // Read already, as the rescan leaves every hand-added song.
    lossless: /\.(flac|wav)$/i.test(rel),
  };
}

describe("needsConversion", () => {
  it("takes every song that is not in the format yet, lossless or not", () => {
    expect(needsConversion(local("FLAC", "a.flac"), "m4a")).toBe(true);
    expect(needsConversion(local("b.WAV"), "mp3")).toBe(true);
    expect(needsConversion(local("c.mp3"), "m4a")).toBe(true);
    expect(needsConversion(local("d.M4A"), "m4a")).toBe(false);
  });
});

describe("parseRule", () => {
  it("reads the type, the target and ffmpeg's options", () => {
    expect(parseRule("FLAC=m4a -c:a alac", "mp3")).toEqual({
      from: ".flac",
      to: { ext: "m4a", audio: ["-c:a", "alac"] },
    });
    // No target: the library format, with soundcli's own encoder settings.
    expect(parseRule("mp3", "opus")).toEqual({ from: ".mp3", to: { ext: "opus" } });
    expect(parseRule("doc=m4a", "m4a")).toBeNull();
    expect(parseRule("flac=", "m4a")).toBeNull();
  });

  it("reads a rule written with spaces around the =", () => {
    expect(parseRule("FLAC = m4a", "mp3")).toEqual({ from: ".flac", to: { ext: "m4a" } });
    expect(parseRule("ogg =mp3 -af volume=0.8", "m4a")).toEqual({
      from: ".ogg",
      to: { ext: "mp3", audio: ["-af", "volume=0.8"] },
    });
  });
});

/** Each group as "type: files". */
const names = (due: ReturnType<typeof dueForConversion>) =>
  due.map((g) => `${g.to.ext}: ${g.tracks.map((t) => path.basename(t.filePath)).join(" ")}`);

describe("dueForConversion", () => {

  it("converts nothing until a rule says so, then only what was added by hand", () => {
    const tracks = [
      local("DJ Sets", "a.mp3"),
      local("FLAC", "b.flac"),
      local("c.wav"),
      local("d.ogg"),
      local("e.m4a"),
      // A download, not something added by hand.
      { ...local("YouTube", "f.mp3"), source: "youtube" as const },
    ];
    expect(dueForConversion(tracks, { ...config, convertRules: undefined })).toEqual([]);
    expect(names(dueForConversion(tracks, config))).toEqual(["m4a: a.mp3"]);
  });

  it("follows the rules in the config, lossless files included", () => {
    const tracks = [local("a.mp3"), local("FLAC", "b.flac"), local("c.wav"), local("d.ogg")];
    const rules = ["flac=m4a -c:a alac", "wav=m4a -c:a alac", "ogg=mp3"];
    const due = dueForConversion(tracks, { ...config, convertRules: rules });
    // The mp3 has no rule now, and each recipe is its own group.
    expect(names(due)).toEqual(["m4a: b.flac", "m4a: c.wav", "mp3: d.ogg"]);
    expect(due[0]!.to.audio).toEqual(["-c:a", "alac"]);
  });

  it("skips a rule whose result another rule would convert again", () => {
    const tracks = [local("a.flac"), local("b.m4a")];
    const due = dueForConversion(tracks, {
      ...config,
      audioFormat: "mp3",
      convertRules: ["flac=m4a -c:a alac", "m4a"],
    });
    expect(names(due)).toEqual(["mp3: b.m4a"]);
  });

  it("does nothing for a song that is in its rule's format already", () => {
    expect(dueForConversion([local("a.mp3")], { ...config, audioFormat: "mp3" })).toEqual([]);
  });
});

describe("autoConvertAdded", () => {
  it("converts a dropped mp3 in place and keeps its id", async () => {
    await fs.mkdir(path.join(dir, "DJ Sets"));
    await fs.writeFile(path.join(dir, "DJ Sets", "a.mp3"), "mp3");
    const library = fakeLibrary();
    // The rescan reads the file first: a song is converted once it is known.
    const readFile = async () => ({ durationSec: 60 });
    await reconcileLibrary(library, new Map(), dir, readFile);
    const [adopted] = library.all();

    expect(await autoConvertAdded({ library, config })).toBe("Converted 1 added song");
    const [after] = library.all();
    expect(after?.id).toBe(adopted?.id);
    expect(after?.filePath).toBe(path.join(dir, "DJ Sets", "a.m4a"));

    // The next rescan sees the converted file as the same song.
    expect((await reconcileLibrary(library, new Map(), dir, readFile)).adopted).toBe(0);
    expect(library.all()).toHaveLength(1);
  });

  it("keeps one entry per song when a rescan lands in the middle of a run", async () => {
    await fs.writeFile(path.join(dir, "a.mp3"), "mp3");
    await fs.writeFile(path.join(dir, "b.mp3"), "mp3");
    const library = fakeLibrary();
    const readFile = async () => ({ durationSec: 60 });
    await reconcileLibrary(library, new Map(), dir, readFile);
    const ids = library.all().map((t) => t.id).sort();

    // The first song lands, then a rescan runs before the second is done.
    convertMock.mockImplementation(async (tracks: Track[], to: Recipe, opts: ConvertOpts) => {
      for (const [i, t] of tracks.entries()) {
        const target = targetPath(t.filePath, to.ext);
        await fs.writeFile(target, "converted");
        await fs.rm(t.filePath, { force: true });
        await opts.onConverted?.({ ...t, filePath: target });
        if (i === 0) {
          expect(converting()).toBe(true);
          await reconcileLibrary(library, new Map(), dir, readFile);
        }
      }
      return {
        result: { converted: tracks.length, failed: [], stopped: false, missingEncoder: false },
        changed: [],
      };
    });

    expect(await autoConvertAdded({ library, config })).toBe("Converted 2 added songs");
    expect(converting()).toBe(false);
    expect(library.all().map((t) => t.id).sort()).toEqual(ids);
    expect(library.all().map((t) => path.basename(t.filePath)).sort()).toEqual(["a.m4a", "b.m4a"]);
  });

  it("gives every type without a rule of its own to a * rule", () => {
    const tracks = [local("a.mp3"), local("b.flac"), local("c.ogg"), local("d.m4a")];
    const due = dueForConversion(tracks, {
      ...config,
      convertRules: ["*=m4a", "ogg=mp3 -b:a 256k"],
    });
    // mp3 is what the ogg rule makes, so * leaves an mp3 where it is.
    expect(names(due)).toEqual(["m4a: b.flac", "mp3: c.ogg"]);
    const other = dueForConversion(tracks, { ...config, convertRules: ["*=m4a", "flac=opus"] });
    expect(names(other)).toEqual(["m4a: a.mp3 c.ogg", "opus: b.flac"]);
    expect(parseRule("*", "m4a")).toEqual({ from: ".*", to: { ext: "m4a" } });
    expect(parseRule("mp3=*", "m4a")).toBeNull();
  });

  it("leaves a song alone until the rescan has read it", () => {
    const unread = { ...local("FLAC", "a.flac"), lossless: undefined };
    expect(dueForConversion([unread], { ...config, convertRules: ["flac"] })).toEqual([]);
  });

  it("waits while downloads run and skips the song that is playing", async () => {
    const library = fakeLibrary([local("p.mp3"), local("q.mp3")]);
    expect(await autoConvertAdded({ library, config, busy: () => true })).toBeNull();
    expect(convertMock).not.toHaveBeenCalled();

    await autoConvertAdded({ library, config, playing: () => path.join(dir, "p.mp3") });
    expect(convertMock.mock.calls[0]![0].map((t: Track) => path.basename(t.filePath))).toEqual([
      "q.mp3",
    ]);
  });

  it("does not retry a file that failed", async () => {
    const library = fakeLibrary([local("bad.mp3")]);
    convertMock.mockImplementation(async (tracks: Track[]) => ({
      result: {
        converted: 0,
        failed: tracks.map((t) => t.filePath),
        stopped: false,
        missingEncoder: false,
      },
      changed: [],
    }));
    expect(await autoConvertAdded({ library, config })).toBe("1 added song could not be converted");
    expect(convertMock).toHaveBeenCalledTimes(1);
    expect(await autoConvertAdded({ library, config })).toBeNull();
    expect(convertMock).toHaveBeenCalledTimes(1);
  });
});
