import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { resolvedFfprobePath } from "../bin/ffmpeg-fetch";
import type { Library } from "./library";
import { libId, type Track } from "./types";
import {
  fileExists,
  fileSizeOf,
  findDuplicates,
  indexAudioByBasename,
  ownerFolderOf,
  pathKey,
  playlistFromPath,
  samePath,
  titleFromFilename,
} from "./drift";
import { sanitizeName } from "../ytdlp/args";

/** What an audio file says about itself. */
export interface FileFacts {
  durationSec?: number;
  title?: string;
  artist?: string;
  /** Its place in its folder, from the track and disc numbers. */
  position?: number;
  /** The audio is lossless (FLAC, WAV, Apple Lossless). */
  lossless?: boolean;
}

/** Hand-added files read at once. */
const READERS = 8;

/** The codecs that lose nothing. */
const LOSSLESS_CODEC = /^(alac|flac|pcm_|wavpack|ape|tta)/;

/** Read a file's length and tags with ffprobe. Null when it cannot be read. */
export async function readAudioFile(file: string): Promise<FileFacts | null> {
  try {
    const { stdout } = await execa(resolvedFfprobePath(), [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "format=duration:format_tags:stream=codec_name:stream_tags",
      "-of",
      "json",
      file,
    ]);
    const probe = JSON.parse(stdout) as {
      format?: { duration?: string; tags?: Record<string, unknown> };
      streams?: { codec_name?: string; tags?: Record<string, unknown> }[];
    };
    // A FLAC spells its tags in capitals, and an Ogg keeps them on the stream.
    const tags: Record<string, string> = {};
    for (const set of [probe.streams?.[0]?.tags, probe.format?.tags]) {
      for (const [k, v] of Object.entries(set ?? {})) tags[k.toLowerCase()] = String(v).trim();
    }
    const count = (v?: string): number | undefined => {
      const n = parseInt(v ?? "", 10);
      return n > 0 ? n : undefined;
    };
    const track = count(tags.track);
    const duration = Number(probe.format?.duration);
    return {
      durationSec: duration > 0 ? duration : undefined,
      title: tags.title || undefined,
      artist: tags.artist || undefined,
      position: track && ((count(tags.disc) ?? 1) - 1) * 1000 + track,
      lossless: LOSSLESS_CODEC.test(probe.streams?.[0]?.codec_name ?? ""),
    };
  } catch {
    return null;
  }
}

export interface ReconcileResult {
  /** Dead index entries removed (file was gone from disk). */
  prunedMissing: number;
  /** Duplicate entries removed (same song saved more than once). */
  mergedDuplicates: number;
  /** Redundant audio files deleted from disk. */
  deletedFiles: number;
  /** Entries whose moved/reorganized file was re-found and re-linked. */
  relinked: number;
  /** Hand-added audio files adopted into the library as "local" tracks. */
  adopted: number;
  /** Ownerless tracks that inherited the owner of the folder they sit in. */
  healedOwners: number;
}

/**
 * Silent library hygiene: drop entries whose audio file is gone, collapse a
 * track indexed twice down to one entry (deleting a redundant second file),
 * adopt audio the user added by hand and read its length and tags, and heal
 * owner drift so a folder never splits into look-alike playlists. Mutates the
 * library in place; never touches the network.
 */
export async function reconcileLibrary(
  library: Library,
  existsCache?: Map<string, boolean>,
  libraryDir?: string,
  readFile: (file: string) => Promise<FileFacts | null> = readAudioFile,
): Promise<ReconcileResult> {
  // No music folder at all is a drive that is not plugged in, or a share that
  // is not mounted. Every song would read as gone: the index would be emptied,
  // and each one adopted back as a hand-added file once the folder returns.
  if (
    libraryDir &&
    !(await fs.stat(libraryDir).then((s) => s.isDirectory(), () => false))
  ) {
    return {
      prunedMissing: 0,
      mergedDuplicates: 0,
      deletedFiles: 0,
      relinked: 0,
      adopted: 0,
      healedOwners: 0,
    };
  }
  let prunedMissing = 0;
  let mergedDuplicates = 0;
  let deletedFiles = 0;
  let relinked = 0;
  let adopted = 0;
  let healedOwners = 0;

  // One walk of the music folder serves both the re-link pass and adoption.
  const byBasename = libraryDir
    ? await indexAudioByBasename(libraryDir)
    : undefined;

  // 0) Re-link first: a track whose file was moved, reorganized, or renamed
  //    inside the library folder should be re-found, not dropped as missing.
  const missing: Track[] = [];
  for (const t of library.all()) {
    if (!(await fileExists(t.filePath, existsCache))) missing.push(t);
  }
  if (missing.length > 0 && libraryDir && byBasename) {
    const missingIds = new Set(missing.map((t) => t.id));
    // Files a present track already points at are off-limits, and each found
    // file is claimed once so two drifted entries never grab the same path.
    const claimed = new Set(
      library
        .all()
        .filter((t) => !missingIds.has(t.id))
        .map((t) => t.filePath),
    );
    const relink = async (t: Track, next: string): Promise<void> => {
      // Merge onto the live entry so a concurrent download upsert isn't clobbered.
      const live = library.get(t.id) ?? t;
      // Folders are the organizing truth: a re-found file takes its new parent
      // folder as its playlist, so renaming a playlist folder or moving songs
      // between folders in a file manager is what re-sorts them in the app.
      await library.upsert({
        ...live,
        filePath: next,
        playlist: playlistFromPath(next, libraryDir, live.owner),
      });
      existsCache?.set(t.filePath, false);
      existsCache?.set(next, true);
      claimed.add(next);
      relinked++;
    };

    // Pass 1 — same filename: a plain move or folder reorganize.
    const stillMissing: Track[] = [];
    for (const t of missing) {
      const next = (byBasename.get(path.basename(t.filePath)) ?? []).find(
        (p) => !claimed.has(p),
      );
      if (next) await relink(t, next);
      else stillMissing.push(t);
    }

    // Pass 2 — same content size: a rename (possibly + move). Only the
    // unclaimed "orphan" files are stat'd, and only when an entry with a
    // recorded size is actually still missing, so the common case stays free.
    const renameable = stillMissing.filter(
      (t) => typeof t.fileSize === "number",
    );
    if (renameable.length > 0) {
      const bySize = new Map<number, string[]>();
      for (const p of [...byBasename.values()].flat()) {
        if (claimed.has(p)) continue;
        const size = await fileSizeOf(p);
        if (size === undefined) continue;
        const arr = bySize.get(size);
        if (arr) arr.push(p);
        else bySize.set(size, [p]);
      }
      for (const t of renameable) {
        const next = bySize.get(t.fileSize!)?.find((p) => !claimed.has(p));
        if (next) await relink(t, next);
      }
    }
  }

  // 1) Prune entries whose file is still gone after the re-link pass.
  for (const t of library.all()) {
    if (!(await fileExists(t.filePath, existsCache))) {
      await library.remove(t.id);
      prunedMissing++;
    }
  }

  // 2) Collapse a track the index holds twice (all still on disk). Only ids
  //    say so: two tracks that share a name are still two tracks, and merging
  //    by name is how a song titled with one emoji kept being deleted for
  //    another. Hand-added files never take part: the app manages what it
  //    downloaded, but it must never delete a file the user put there.
  for (const group of findDuplicates(
    library.all().filter((t) => t.source !== "local"),
  )) {
    // The survivor is the entry a sync asks for by id, then the oldest.
    const canonical = (t: Track): boolean =>
      t.id === libId(t.source, t.sourceTrackId, t.owner);
    const sorted = [...group.tracks].sort(
      (a, b) =>
        Number(canonical(b)) - Number(canonical(a)) ||
        a.addedAt.localeCompare(b.addedAt),
    );
    for (const dup of sorted.slice(1)) {
      // Never a file some other entry still points to: the survivor usually
      // shares it, and deleting it would take the song both entries name.
      const held = library
        .all()
        .some((t) => t.id !== dup.id && samePath(t.filePath, dup.filePath));
      if (dup.filePath && !held) {
        try {
          await fs.rm(dup.filePath, { force: true });
          existsCache?.set(dup.filePath, false);
          deletedFiles++;
        } catch {
          // locked or undeletable; the index entry still goes.
        }
      }
      await library.remove(dup.id);
      mergedDuplicates++;
    }
  }

  // 3) Adopt hand-added audio: any file in the library folder that no entry
  //    claims becomes a "local" track, titled from its filename and grouped by
  //    its folder, so music imported outside the downloader still renders.
  if (libraryDir && byBasename) {
    // A download that lands on a path an adopted track already holds (e.g. the
    // song was imported by hand first) wins: the richer entry keeps the file
    // and the local shadow goes, so the two never coexist.
    //
    // Paths are compared the way the file system would: a playlist folder
    // renamed only by letter case is the same folder on Windows, and reading
    // it as another one indexed its files twice.
    const downloadPaths = new Set(
      library
        .all()
        .filter((t) => t.source !== "local")
        .map((t) => pathKey(t.filePath)),
    );
    for (const t of library.all()) {
      if (
        t.source === "local" &&
        (downloadPaths.has(pathKey(t.filePath)) ||
          // A Mac's "._" twin, adopted before the walk knew to skip them.
          path.basename(t.filePath).startsWith("._"))
      ) {
        await library.remove(t.id);
      }
    }

    const claimed = new Set(library.all().map((t) => pathKey(t.filePath)));
    const adoptions: Track[] = [];
    for (const paths of byBasename.values()) {
      for (const p of paths) {
        if (claimed.has(pathKey(p))) continue;
        // The stat doubles as the existence check: the walk predates this
        // run's prune/dedupe deletions, so a listed file may be gone by now.
        let stat;
        try {
          stat = await fs.stat(p);
        } catch {
          continue;
        }
        const rel = path.relative(libraryDir, p);
        // Ids are path-derived; if a moved track still holds this id (a new
        // file appeared at its old spot), salt with the size so the adoption
        // never overwrites the survivor's entry.
        let id = libId("local", rel);
        if (library.get(id)) id = libId("local", `${rel}#${stat.size}`);
        adoptions.push({
          id,
          source: "local",
          sourceTrackId: rel,
          ...titleFromFilename(path.basename(p)),
          filePath: p,
          fileSize: stat.size,
          playlist: playlistFromPath(p, libraryDir),
          addedAt: stat.mtime.toISOString(),
        });
        existsCache?.set(p, true);
      }
    }
    if (adoptions.length > 0) {
      await library.upsertMany(adoptions);
      adopted = adoptions.length;
    }
  }

  // 3b) Read each hand-added file once: whether it is lossless (unset means
  //     not read yet), its length, and the title, artist and track number in
  //     its tags, which say more than a filename can ("01. Title" names no
  //     artist). The tags name a song nobody has played yet; one that has
  //     been played keeps the name it has.
  const unread = library
    .all()
    .filter((t) => t.source === "local" && t.lossless === undefined);
  const read: Track[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(READERS, unread.length) }, async () => {
      while (next < unread.length) {
        const entry = unread[next++]!;
        const facts = await readFile(entry.filePath);
        // The live entry, so a change made meanwhile is kept.
        const t = library.get(entry.id);
        if (!t || !facts) continue;
        const named = facts.title !== undefined && t.durationSec === undefined;
        read.push({
          ...t,
          lossless: facts.lossless === true,
          durationSec: t.durationSec ?? facts.durationSec,
          ...(named
            ? {
                title: facts.title!,
                artist: facts.artist ?? t.artist,
                playlistPos: t.playlistPos ?? facts.position,
              }
            : {}),
        });
        // Kept as it goes: a big folder's first read takes minutes, and a
        // quit before the end would otherwise start it over next time.
        if (read.length >= 250) await library.upsertMany(read.splice(0));
      }
    }),
  );
  if (read.length > 0) await library.upsertMany(read);

  // 4) Heal owner drift: the download layout files every owned track under
  //    <Source>/<owner>/…, so a folder's rightful owner is the sibling owner
  //    whose handle names that very folder. Ownerless neighbors (adoptions,
  //    cross-source strays) inherit it; a track owned by someone else just
  //    visiting the folder neither heals nor blocks. Without this, dedupe
  //    scopes the strays globally and metadata grouping splits the folder
  //    into look-alike playlists. The playlist re-derives with the owner so
  //    the owner segment of the path stops reading as a playlist name.
  if (libraryDir) {
    const byDir = new Map<string, Track[]>();
    for (const t of library.all()) {
      // Case-folded: Windows paths are case-insensitive, and on other OSes a
      // false merge is harmless (an ambiguous group simply never heals).
      const dir = path.dirname(t.filePath).toLowerCase();
      const arr = byDir.get(dir);
      if (arr) arr.push(t);
      else byDir.set(dir, [t]);
    }
    const heals: Track[] = [];
    for (const members of byDir.values()) {
      if (members.every((t) => t.owner)) continue;
      const folder = ownerFolderOf(members[0]!.filePath, libraryDir);
      if (!folder) continue;
      const owners = new Set(
        members
          .map((t) => t.owner)
          .filter((o): o is string => Boolean(o))
          .filter((o) => sanitizeName(o).toLowerCase() === folder.toLowerCase()),
      );
      if (owners.size !== 1) continue;
      const [owner] = owners;
      for (const t of members) {
        if (t.owner) continue;
        // Merge onto the live entry so a concurrent upsert isn't clobbered.
        const live = library.get(t.id) ?? t;
        heals.push({
          ...live,
          owner,
          playlist: playlistFromPath(live.filePath, libraryDir, owner),
        });
      }
    }
    if (heals.length > 0) {
      await library.upsertMany(heals);
      healedOwners = heals.length;
    }
  }

  // Record file sizes for present tracks so a future rename can be matched by
  // content, not name. Stat first (slow), then apply against the live entries in
  // one synchronous pass, so a download upserting the same track mid-stat is
  // never clobbered. One stat per not-yet-recorded track, then none.
  if (libraryDir) {
    const sizes = new Map<string, number>();
    for (const t of library.all()) {
      if (typeof t.fileSize === "number") continue;
      const size = await fileSizeOf(t.filePath);
      if (size !== undefined) sizes.set(t.id, size);
    }
    const updates: Track[] = [];
    for (const [id, size] of sizes) {
      const live = library.get(id);
      if (live && typeof live.fileSize !== "number") {
        updates.push({ ...live, fileSize: size });
      }
    }
    if (updates.length > 0) await library.upsertMany(updates);
  }

  return {
    prunedMissing,
    mergedDuplicates,
    deletedFiles,
    relinked,
    adopted,
    healedOwners,
  };
}
