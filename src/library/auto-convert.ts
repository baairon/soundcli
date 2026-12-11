// A song dropped into the music folder by hand is converted by the rules in
// `convertRules`: the rescan adopts and reads it (see reconcile), and this
// re-encodes it in place. There are no rules to begin with, and a type
// without a rule stays exactly as it is.

import path from "node:path";
import type { Config } from "../config/config";
import { DEFAULT_AUDIO_FORMAT } from "../ytdlp/args";
import { convertLibrary, needsConversion, type Recipe } from "./convert";
import { AUDIO_EXTS } from "./drift";
import type { Library } from "./library";
import type { Track } from "./types";

/** The rule type that takes every file type without a rule of its own. */
const ANY = ".*";

/**
 * Read one rule: the type it takes (`*` for every type without a rule of its
 * own), `=` what that becomes, then ffmpeg's audio options for it, as in
 * `ogg=mp3 -b:a 256k`. Without a target the song joins the library format;
 * without options soundcli's own settings apply, which keep a lossless song
 * lossless when it becomes m4a. Null when the line is not a rule.
 */
export function parseRule(line: string, format: string): { from: string; to: Recipe } | null {
  // "flac = m4a" as well: split apart, "= m4a" went to ffmpeg as options.
  const [head = "", ...audio] = line.trim().replace(/\s*=\s*/, "=").split(/\s+/);
  const [from = "", ext = format] = head.toLowerCase().split("=");
  if (!(`.${from}` === ANY || AUDIO_EXTS.has(`.${from}`)) || !AUDIO_EXTS.has(`.${ext}`)) return null;
  return { from: `.${from}`, to: audio.length > 0 ? { ext, audio } : { ext } };
}

export interface AutoConvertDeps {
  library: Pick<Library, "all" | "upsertMany">;
  config: Config;
  /** True while downloads run: yt-dlp's half-made files must never be touched. */
  busy?: () => boolean;
  /** The file the player has open; Windows won't let it be replaced. */
  playing?: () => string | undefined;
  /** Awaited before the first encode (the ffmpeg fetch). */
  ensureTools?: () => Promise<void>;
  signal?: AbortSignal;
}

/** What the rules make of a file type; undefined when they leave it alone. */
function ruleFor(config: Config): (ext: string) => Recipe | undefined {
  const rules = new Map<string, Recipe>();
  for (const line of config.convertRules ?? []) {
    const rule = parseRule(line, config.audioFormat ?? DEFAULT_AUDIO_FORMAT);
    if (rule) rules.set(rule.from, rule.to);
  }
  // A type that is already its own target has nothing to do, and a type
  // that some rule makes is where songs end up, so `*` leaves it alone.
  const made = new Set([...rules.values()].map((to) => `.${to.ext}`));
  const take = (ext: string): Recipe | undefined => {
    const to = rules.get(ext) ?? (made.has(ext) ? undefined : rules.get(ANY));
    return to && `.${to.ext}` !== ext ? to : undefined;
  };
  // A result that another rule would convert again is left alone: the two
  // rules would re-encode the song on every rescan.
  const chained = [...rules].filter(([, to]) => take(`.${to.ext}`));
  for (const [from] of chained) rules.delete(from);
  return take;
}

/** The hand-added songs a rule takes, grouped by what they become. */
export function dueForConversion(
  tracks: readonly Track[],
  config: Config,
): { to: Recipe; tracks: Track[] }[] {
  const take = ruleFor(config);
  const due = new Map<Recipe, Track[]>();
  for (const t of tracks) {
    if (t.source !== "local") continue;
    const to = take(path.extname(t.filePath).toLowerCase());
    if (!to || !needsConversion(t, to.ext)) continue;
    due.set(to, [...(due.get(to) ?? []), t]);
  }
  return [...due].map(([to, group]) => ({ to, tracks: group }));
}

/** Files that failed in this process: a broken one isn't retried on every rescan. */
const failed = new Set<string>();
let running = false;

/**
 * True while a run is going. A rescan waits for it: between a song's new
 * file landing and its entry being written, the rescan would drop the entry
 * and adopt the file as another song.
 */
export const converting = (): boolean => running;

/**
 * Convert what is due and return the line to show for it, or null when
 * nothing was converted. A track keeps its id, so its play history stays.
 * Does nothing while a run is going or downloads are in flight; the next
 * rescan tries again.
 */
export async function autoConvertAdded(deps: AutoConvertDeps): Promise<string | null> {
  if (running || deps.busy?.()) return null;
  const playing = deps.playing?.();
  const due = dueForConversion(
    deps.library.all().filter((t) => !failed.has(t.filePath) && t.filePath !== playing),
    deps.config,
  );
  if (due.length === 0) return null;
  running = true;
  try {
    await deps.ensureTools?.();
    let n = 0;
    let lost = 0;
    for (const { to, tracks } of due) {
      const { result } = await convertLibrary(tracks, to, {
        signal: deps.signal,
        // Written as each song lands, so the list stays playable through a
        // long run and a quit in the middle of one loses nothing.
        onConverted: (t) => deps.library.upsertMany([t]),
      });
      // An ffmpeg without the encoder fails every file the same way.
      const bad = result.missingEncoder ? tracks.map((t) => t.filePath) : result.failed;
      for (const file of bad) failed.add(file);
      n += result.converted;
      lost += bad.length;
    }
    // A failure is said once too: a rule with a mistake in it would
    // otherwise look like nothing happening at all.
    const songs = (k: number): string => `${k} added song${k === 1 ? "" : "s"}`;
    if (lost === 0) return n > 0 ? `Converted ${songs(n)}` : null;
    return n > 0
      ? `Converted ${songs(n)}, ${lost} could not be converted`
      : `${songs(lost)} could not be converted`;
  } finally {
    running = false;
  }
}
