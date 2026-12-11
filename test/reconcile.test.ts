import { describe, it, expect, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reconcileLibrary, type FileFacts } from "../src/library/reconcile";
import type { Library } from "../src/library/library";
import type { Track } from "../src/library/types";

function track(over: Partial<Track>): Track {
  const id = over.id ?? "youtube:x";
  return {
    id,
    source: "youtube",
    // Each id is its own track unless a test says two entries are one.
    sourceTrackId: id.slice(id.lastIndexOf(":") + 1),
    title: "Ember",
    artist: "Lumen",
    filePath: "/nope.mp3",
    addedAt: "2024-01-01T00:00:00.000Z",
    ...over,
  };
}

/** A minimal in-memory Library (no disk persistence) for testing reconcile. */
function fakeLibrary(tracks: Track[]): Library {
  const map = new Map(tracks.map((t) => [t.id, t]));
  return {
    all: () => [...map.values()],
    get: (id: string) => map.get(id),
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

describe("reconcileLibrary", () => {
  it("prunes missing files, merges duplicates, and keeps one real copy", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const kept = path.join(dir, "kept.mp3");
    const dup = path.join(dir, "dup.mp3");
    await fs.writeFile(kept, "audio");
    await fs.writeFile(dup, "audio");
    const gone = path.join(dir, "gone.mp3"); // never created

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: kept, addedAt: "2024-01-01T00:00:00Z" }),
      track({
        id: "youtube:legacy", // the same track under an older id → loses
        sourceTrackId: "a",
        filePath: dup,
        addedAt: "2024-02-01T00:00:00Z",
      }),
      track({ id: "youtube:c", title: "Gone", artist: "X", filePath: gone }),
    ]);

    const r = await reconcileLibrary(library);

    expect(r.prunedMissing).toBe(1);
    expect(r.mergedDuplicates).toBe(1);
    expect(r.deletedFiles).toBe(1);

    // Only the earliest copy survives.
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);
    // The kept file is intact; the redundant one is deleted.
    await expect(fs.access(kept)).resolves.toBeUndefined();
    await expect(fs.access(dup)).rejects.toThrow();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never deletes a different track that shares a name", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const files = ["one.mp3", "two.mp3", "three.mp3"].map((n) =>
      path.join(dir, n),
    );
    for (const f of files) await fs.writeFile(f, "audio");

    // Another upload under the very same name, and the same song from another
    // source: a name is not an id, so all three stay.
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: files[0] }),
      track({ id: "youtube:b", filePath: files[1] }),
      track({ id: "soundcloud:c", source: "soundcloud", filePath: files[2] }),
    ]);
    const r = await reconcileLibrary(library);

    expect(r.mergedDuplicates).toBe(0);
    expect(r.deletedFiles).toBe(0);
    expect(library.all()).toHaveLength(3);
    for (const f of files) await expect(fs.access(f)).resolves.toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps the entry a sync asks for when one track is indexed twice", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const twin = { source: "soundcloud" as const, owner: "lumen", filePath: f };
    const library = fakeLibrary([
      track({ ...twin, id: "soundcloud:1", addedAt: "2024-01-01T00:00:00Z" }),
      track({
        ...twin,
        id: "soundcloud:lumen:1",
        addedAt: "2024-02-01T00:00:00Z",
      }),
    ]);
    const r = await reconcileLibrary(library);

    // The older entry loses: its id is not the one a sync looks up. The file
    // they share stays.
    expect(library.all().map((t) => t.id)).toEqual(["soundcloud:lumen:1"]);
    expect(r.deletedFiles).toBe(0);
    await expect(fs.access(f)).resolves.toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("is a no-op for a tidy library", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);
    const r = await reconcileLibrary(library);

    expect(r).toEqual({
      prunedMissing: 0,
      mergedDuplicates: 0,
      deletedFiles: 0,
      relinked: 0,
      adopted: 0,
      healedOwners: 0,
    });
    expect(library.all()).toHaveLength(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-links a file moved within the library instead of pruning it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-move-"));
    const moved = path.join(dir, "sub", "song.mp3");
    await fs.mkdir(path.dirname(moved), { recursive: true });
    await fs.writeFile(moved, "audio");
    // The index still points at the old location; only the moved file exists.
    const stale = path.join(dir, "song.mp3");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: stale })]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.prunedMissing).toBe(0);
    expect(library.all()[0]!.filePath).toBe(moved);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("still prunes a file that is genuinely gone", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-gone-"));
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: path.join(dir, "ghost.mp3") }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);
    expect(library.all()).toHaveLength(0);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("leaves the index alone while the music folder is not there", async () => {
    // A drive that is not plugged in: every song would read as gone.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-drive-"));
    const lib = path.join(dir, "Music");
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: path.join(lib, "song.mp3") }),
    ]);
    const r = await reconcileLibrary(library, undefined, lib);

    expect(r.prunedMissing).toBe(0);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);
    // With the folder there, a song that is gone from it is pruned.
    await fs.mkdir(lib);
    expect((await reconcileLibrary(library, undefined, lib)).prunedMissing).toBe(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never steals a present track's file when re-linking", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-claim-"));
    const present = path.join(dir, "song.mp3");
    await fs.writeFile(present, "audio"); // belongs to a, still on disk

    // b points at a missing path with the same basename; a's file is the only one.
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: present }),
      track({
        id: "youtube:b",
        title: "Other",
        artist: "Z",
        filePath: path.join(dir, "missing", "song.mp3"),
      }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    // b can't take a's file, so b is pruned and a survives untouched.
    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);
    expect(library.all()[0]!.filePath).toBe(present);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-links a renamed file by its recorded content size", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-rename-"));
    const renamed = path.join(dir, "a totally different name.mp3");
    await fs.writeFile(renamed, "some audio bytes"); // 16 bytes
    const stale = path.join(dir, "original.mp3"); // gone, different basename

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: stale, fileSize: 16 }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.prunedMissing).toBe(0);
    expect(library.all()[0]!.filePath).toBe(renamed);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("prunes a renamed file when no size was ever recorded", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-norec-"));
    await fs.writeFile(path.join(dir, "renamed.mp3"), "audio");
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: path.join(dir, "old.mp3") }), // no fileSize
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("adopts a hand-added file as a local track grouped by its folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-adopt-"));
    const f = path.join(dir, "My Mix", "Lumen - Ember.mp3");
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(1);
    const t = library.all()[0]!;
    expect(t.source).toBe("local");
    expect(t.title).toBe("Ember");
    expect(t.artist).toBe("Lumen");
    expect(t.playlist).toBe("My Mix");
    expect(t.filePath).toBe(f);
    expect(t.fileSize).toBe(5);

    // A second run adopts nothing new: the entry claims its file.
    const again = await reconcileLibrary(library, undefined, dir);
    expect(again.adopted).toBe(0);
    expect(library.all()).toHaveLength(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads a hand-added file once: its length, its tags and whether it is lossless", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-read-"));
    const at = (name: string) => path.join(dir, "Glass Hours", name);
    const rip = at("02. Ember.flac");
    const untagged = at("Lumen - Salt Lines.mp3");
    const broken = at("03. Static.flac");
    const played = at("04. Loose.flac");
    const renamed = at("Lumen - My Name.m4a");
    await fs.mkdir(path.dirname(rip), { recursive: true });
    for (const f of [rip, untagged, broken, played, renamed]) await fs.writeFile(f, "audio");

    const asked: string[] = [];
    const readFile = async (file: string) => {
      asked.push(path.basename(file));
      if (file === broken) return null;
      if (file === untagged) return { durationSec: 200 };
      return { durationSec: 200, title: "Ember", artist: "Tidewater", position: 2, lossless: true };
    };
    const old = (id: string, filePath: string, over: Partial<Track>) =>
      track({ id, source: "local", sourceTrackId: id, filePath, durationSec: 90, ...over });
    const library = fakeLibrary([
      // Both were in the library, and played, before files were read.
      old("local:played", played, { title: "04. Loose", artist: undefined }),
      old("local:renamed", renamed, { title: "My Name", artist: "Lumen" }),
    ]);
    await reconcileLibrary(library, undefined, dir, readFile);
    const byFile = (f: string) => library.all().find((t) => t.filePath === f)!;

    // A new file takes what its tags say.
    expect(byFile(rip)).toMatchObject({
      title: "Ember",
      artist: "Tidewater",
      durationSec: 200,
      playlistPos: 2,
      lossless: true,
    });
    // One without tags keeps what its name says, and gains its length.
    expect(byFile(untagged)).toMatchObject({
      title: "Salt Lines",
      artist: "Lumen",
      durationSec: 200,
      lossless: false,
    });
    // One that cannot be read keeps its filename.
    expect(byFile(broken).title).toBe("03. Static");
    expect(byFile(broken).durationSec).toBeUndefined();
    // A song that was played before keeps its name and its length, and
    // learns that it is lossless.
    expect(byFile(played)).toMatchObject({ title: "04. Loose", durationSec: 90, lossless: true });
    expect(byFile(renamed)).toMatchObject({ title: "My Name", artist: "Lumen", lossless: true });
    expect(byFile(renamed).playlistPos).toBeUndefined();

    // Only the unread file is asked about again.
    asked.length = 0;
    await reconcileLibrary(library, undefined, dir, readFile);
    expect(asked).toEqual(["03. Static.flac"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps what it has read of a big folder when the rescan is cut short", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-big-"));
    for (let i = 0; i < 300; i++) {
      await fs.writeFile(path.join(dir, `${i} Ember.mp3`), "audio");
    }
    // The last file is never read: the app quits first.
    let calls = 0;
    const readFile = (): Promise<FileFacts | null> =>
      ++calls === 300 ? new Promise(() => {}) : Promise.resolve({ durationSec: 60 });
    const library = fakeLibrary([]);
    void reconcileLibrary(library, undefined, dir, readFile);

    await vi.waitFor(() =>
      expect(library.all().filter((t) => t.durationSec === 60).length).toBeGreaterThanOrEqual(250),
    );

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never adopts a file a download already claims", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-claimed-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(0);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("drops a local shadow once a download lands on the same file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-shadow-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([
      track({ id: "local:song.mp3", source: "local", filePath: f }),
      track({ id: "youtube:a", filePath: f }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(0);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("drops a Mac's '._' twin that an earlier version adopted", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-twin-"));
    const twin = path.join(dir, "._song.mp3");
    await fs.writeFile(path.join(dir, "song.mp3"), "audio");
    await fs.writeFile(twin, "x");

    const library = fakeLibrary([
      track({ id: "local:._song.mp3", source: "local", filePath: twin }),
    ]);
    await reconcileLibrary(library, undefined, dir, async () => null);

    expect(library.all().map((t) => path.basename(t.filePath))).toEqual(["song.mp3"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it.runIf(process.platform === "win32")(
    "drops a local shadow whose path differs only by letter case",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-shadow-"));
      const f = path.join(dir, "Warm Up", "song.mp3");
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, "audio");

      // One file on a case-insensitive disk, named two ways.
      const library = fakeLibrary([
        track({
          id: "local:warm up/song.mp3",
          source: "local",
          filePath: path.join(dir, "warm up", "song.mp3"),
        }),
        track({ id: "youtube:a", filePath: f }),
      ]);
      await reconcileLibrary(library, undefined, dir);

      expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);

      await fs.rm(dir, { recursive: true, force: true });
    },
  );

  it("never dedupe-deletes hand-added files, even twins", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-twins-"));
    const a = path.join(dir, "one", "Lumen - Ember.mp3");
    const b = path.join(dir, "two", "Lumen - Ember.mp3");
    for (const f of [a, b]) {
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, "audio");
    }

    const library = fakeLibrary([]);
    const r = await reconcileLibrary(library, undefined, dir);

    // Both adopted; the duplicate pass leaves user files alone.
    expect(r.adopted).toBe(2);
    expect(r.mergedDuplicates).toBe(0);
    expect(r.deletedFiles).toBe(0);
    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).resolves.toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("follows a hand-added track moved to another folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-lmove-"));
    const before = path.join(dir, "Focus", "song.mp3");
    await fs.mkdir(path.dirname(before), { recursive: true });
    await fs.writeFile(before, "audio");

    const library = fakeLibrary([]);
    await reconcileLibrary(library, undefined, dir);
    expect(library.all()[0]!.playlist).toBe("Focus");

    // Move it in a file manager; the entry follows instead of duplicating.
    const after = path.join(dir, "Sleep", "song.mp3");
    await fs.mkdir(path.dirname(after), { recursive: true });
    await fs.rename(before, after);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.adopted).toBe(0);
    expect(library.all()).toHaveLength(1);
    expect(library.all()[0]!.filePath).toBe(after);
    expect(library.all()[0]!.playlist).toBe("Sleep");

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-sorts a re-linked track under its new folder's playlist", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-resort-"));
    const moved = path.join(dir, "Chillwave", "song.mp3");
    await fs.mkdir(path.dirname(moved), { recursive: true });
    await fs.writeFile(moved, "audio");
    // The index still has the old folder (renamed on disk) and its old name.
    const stale = path.join(dir, "Chill", "song.mp3");

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: stale, playlist: "Chill" }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(library.all()[0]!.filePath).toBe(moved);
    expect(library.all()[0]!.playlist).toBe("Chillwave");

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("backfills file sizes for present tracks so future renames re-link", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-size-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio"); // 5 bytes
    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);

    await reconcileLibrary(library, undefined, dir);

    expect(library.all()[0]!.fileSize).toBe(5);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("heals ownerless strays into the owner whose handle names the folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-heal-"));
    const liked = path.join(dir, "SoundCloud", "lumen", "Liked Songs");
    await fs.mkdir(liked, { recursive: true });
    const owned = path.join(liked, "nyx - reverie.m4a");
    const stray = path.join(liked, "grey tide - eos.opus");
    const visitor = path.join(liked, "guest - tune.m4a");
    const handAdded = path.join(liked, "Murmurlin - her.m4a");
    for (const f of [owned, stray, visitor, handAdded]) {
      await fs.writeFile(f, "audio");
    }

    const library = fakeLibrary([
      track({
        id: "soundcloud:a",
        source: "soundcloud",
        owner: "lumen",
        playlist: "Liked Songs",
        filePath: owned,
      }),
      // Downloaded via another source into the same folder: no owner.
      track({
        id: "youtube:b",
        title: "eos",
        artist: "grey tide",
        playlist: "Liked Songs",
        filePath: stray,
      }),
      // Another handle's track sorted into the folder by hand: it neither
      // heals nor blocks, and keeps its own owner.
      track({
        id: "soundcloud:v",
        source: "soundcloud",
        owner: "someone_else",
        title: "tune",
        artist: "guest",
        playlist: "Liked Songs",
        filePath: visitor,
      }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    // The hand-added file was adopted, then every ownerless track in the
    // folder inherits lumen, so the sets panel shows a single "Liked Songs".
    expect(r.adopted).toBe(1);
    expect(r.healedOwners).toBe(2);
    expect(library.get("soundcloud:v")!.owner).toBe("someone_else");
    for (const t of library.all()) {
      if (t.id === "soundcloud:v") continue;
      expect(t.owner).toBe("lumen");
      expect(t.playlist).toBe("Liked Songs");
    }

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never heals outside the download layout's owner folders", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-mixed-"));
    const mix = path.join(dir, "Mix");
    await fs.mkdir(mix, { recursive: true });
    const a = path.join(mix, "a.mp3");
    const b = path.join(mix, "b.mp3");
    for (const f of [a, b]) await fs.writeFile(f, "audio");

    const library = fakeLibrary([
      // Owned, but "Mix" is not <Source>/<owner>: no owner to arbitrate.
      track({ id: "soundcloud:a", source: "soundcloud", owner: "one", filePath: a }),
      track({ id: "youtube:b", title: "B", filePath: b }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.healedOwners).toBe(0);
    expect(library.get("youtube:b")!.owner).toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });
});
