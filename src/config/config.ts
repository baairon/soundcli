import { promises as fs } from "node:fs";
import path from "node:path";
import { parseSpotifyInput } from "../sources/spotify/public";
import { normalizeSpotifyHandle } from "../sources/spotify/handle";
import { configFile, defaultLibraryDir } from "./paths";
import { resolveDefaultLibraryDir } from "./music-dir";
import { DEFAULT_AUDIO_FORMAT, type AudioFormat } from "../ytdlp/args";

export interface Config {
  /** Where downloaded audio files live. */
  libraryDir: string;
  /** The user's YouTube handle (public playlists). */
  youtubeHandle?: string;
  /** The user's SoundCloud handle (public likes + sets). */
  soundcloudHandle?: string;
  /** The user's Spotify username (public playlists on their profile). */
  spotifyHandle?: string;
  /** @deprecated Migrated to spotifyHandle when it was a user id. */
  spotifyProfile?: string;
  /** Whether the first-run wizard has completed. */
  firstRunComplete: boolean;
  /** Check for yt-dlp updates at every launch (staged, applied when idle). */
  ytdlpAutoUpdate?: boolean;
  /**
   * Container every download lands in. Optional so a config written before
   * the setting existed still reads as the m4a default.
   */
  audioFormat?: AudioFormat;
  /**
   * What a song added to the folder by hand becomes, one rule per file type
   * and `*` for the rest: `mp3` joins `audioFormat`, `ogg=mp3 -b:a 256k`
   * names the target and ffmpeg's audio options (see library/auto-convert).
   * No rules to begin with: nothing is converted.
   */
  convertRules?: string[];
  /** Library tabs shown first, in this order. */
  tabOrder?: string[];
  /**
   * The tabs beyond All and the platforms, one rule each: `<tab>=artist:<name>`
   * shows every song by that artist under that tab (see library/categories).
   */
  tabRules?: string[];
  /** Songs downloaded at once. */
  parallelDownloads?: number;
}

export const DEFAULT_PARALLEL_DOWNLOADS = 3;
export const MAX_PARALLEL_DOWNLOADS = 8;

/**
 * The file is edited by hand too, so a key of the wrong shape is dropped and
 * its default applies, rather than a typo breaking the library or the queue.
 */
function dropMalformed(cfg: Config): Config {
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const n = cfg.parallelDownloads;
  if (!strings(cfg.tabOrder)) delete cfg.tabOrder;
  if (!strings(cfg.tabRules)) delete cfg.tabRules;
  if (!strings(cfg.convertRules)) delete cfg.convertRules;
  if (!(Number.isInteger(n) && n! >= 1 && n! <= MAX_PARALLEL_DOWNLOADS)) delete cfg.parallelDownloads;
  return cfg;
}

/** Drop deprecated keys before returning config or writing it to disk. */
export function stripDeprecatedConfig(config: Config): Config {
  const { spotifyProfile: _, ...rest } = config;
  return rest;
}

export const defaultConfig: Config = {
  libraryDir: defaultLibraryDir,
  youtubeHandle: undefined,
  soundcloudHandle: undefined,
  spotifyHandle: undefined,
  spotifyProfile: undefined,
  firstRunComplete: false,
  ytdlpAutoUpdate: true,
  audioFormat: DEFAULT_AUDIO_FORMAT,
};

/**
 * `strict` refuses a file that is there but will not parse, instead of
 * answering with the defaults: whatever writes the config or reports on it
 * must not take the defaults for the user's settings.
 */
export async function loadConfig(file: string = configFile, strict = false): Promise<Config> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    // True first run (no config yet): ask the OS where Music really lives.
    // Once a config file exists this never runs again, so the registry is
    // queried at most once per machine.
    return { ...defaultConfig, libraryDir: await resolveDefaultLibraryDir() };
  }
  try {
    // Notepad and PowerShell 5.1 can start the file with a byte order mark.
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Partial<Config>;
    const cfg = { ...defaultConfig, ...parsed };
    if (!cfg.spotifyHandle && parsed.spotifyProfile) {
      const ref = parseSpotifyInput(parsed.spotifyProfile);
      if (ref.type === "user") {
        cfg.spotifyHandle = normalizeSpotifyHandle(parsed.spotifyProfile);
      }
    }
    return dropMalformed(stripDeprecatedConfig(cfg));
  } catch (e) {
    if (strict && raw.trim() !== "") {
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(`${file} is not valid JSON (${why}): fix it, or delete it to start over`);
    }
    return { ...defaultConfig };
  }
}

export async function saveConfig(
  config: Config,
  file: string = configFile,
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Through a temp file and a rename: patchConfig in another process reads
  // this file before it writes, and must never read half of it.
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(
    tmp,
    JSON.stringify(stripDeprecatedConfig(config), null, 2),
    "utf8",
  );
  await fs.rename(tmp, file);
  // Pre-create the music folder so downloads and "open folder" always land
  // somewhere real; a bad path must never break a config save.
  await fs.mkdir(config.libraryDir, { recursive: true }).catch(() => {});
}

/** One config write at a time within this process. */
let patching: Promise<unknown> = Promise.resolve();

/**
 * Change the config as it is on disk now, not as this process last read it.
 * The dashboard and `sndcli config` both write here, so a setting changed by
 * one is never put back by the other's next save. A file a hand edit broke
 * is left as it is, rather than replaced by the defaults.
 */
export function patchConfig(
  change: (current: Config) => Config,
  file: string = configFile,
): Promise<Config> {
  const next = patching.then(async () => {
    const updated = change(await loadConfig(file, true));
    await saveConfig(updated, file);
    return updated;
  });
  patching = next.catch(() => {});
  return next;
}

/**
 * The keys that differ between two configs, for writing only what the
 * dashboard itself changed. A removed key comes back as undefined, which a
 * save leaves out of the file.
 */
export function changedKeys(prev: Config, next: Config): Partial<Config> {
  const a = prev as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out[k] = b[k];
  }
  return out as Partial<Config>;
}
