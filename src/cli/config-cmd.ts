// `sndcli config`: read and change settings from a shell. Every write goes
// through patchConfig, so this command and an open dashboard never undo each
// other. A dashboard that is open picks a change up at its next rescan.

import path from "node:path";
import {
  DEFAULT_PARALLEL_DOWNLOADS,
  MAX_PARALLEL_DOWNLOADS,
  loadConfig,
  patchConfig,
  type Config,
} from "../config/config";
import { configFile, defaultLibraryDir } from "../config/paths";
import { parseRule } from "../library/auto-convert";
import { parseTabRule } from "../library/categories";
import { persistableHandle } from "../sources/persist-handle";
import { expandTilde } from "../util/format";
import { AUDIO_FORMATS, DEFAULT_AUDIO_FORMAT } from "../ytdlp/args";
import type { CliCommand } from "./args";

type ConfigCommand = Extract<CliCommand, { kind: "config" }>;

export interface Setting {
  key: keyof Config;
  type: "path" | "handle" | "bool" | "enum" | "int" | "list";
  /** The value in effect when the key is absent. */
  default: unknown;
  description: string;
  /** What an enum allows. */
  values?: readonly string[];
  min?: number;
  max?: number;
  /** The source a handle belongs to. */
  source?: "youtube" | "soundcloud" | "spotify";
  /** Why a list item is not allowed, when it is not. */
  check?: (item: string) => string | undefined;
}

/** Every setting a user can change. */
export const SETTINGS: readonly Setting[] = [
  {
    key: "libraryDir",
    type: "path",
    default: defaultLibraryDir,
    description:
      "Where your music lives. Setting it here moves no files; the dashboard's Settings can move them.",
  },
  {
    key: "audioFormat",
    type: "enum",
    default: DEFAULT_AUDIO_FORMAT,
    values: AUDIO_FORMATS.map((f) => f.id),
    description: "The format new downloads and conversions use.",
  },
  {
    key: "youtubeHandle",
    type: "handle",
    source: "youtube",
    default: undefined,
    description: "Your YouTube handle, for your public playlists.",
  },
  {
    key: "soundcloudHandle",
    type: "handle",
    source: "soundcloud",
    default: undefined,
    description: "Your SoundCloud handle, for your likes and sets.",
  },
  {
    key: "spotifyHandle",
    type: "handle",
    source: "spotify",
    default: undefined,
    description: "Your Spotify username, for the public playlists on your profile.",
  },
  {
    key: "ytdlpAutoUpdate",
    type: "bool",
    default: true,
    description: "Fetch a newer yt-dlp when one is out.",
  },
  {
    key: "convertRules",
    type: "list",
    default: [],
    description:
      'What a song you add to the folder yourself becomes, one rule per file type. "mp3" joins audioFormat; "ogg=mp3 -b:a 256k" names the target and passes the rest to ffmpeg as audio options; "*=m4a" takes every other type. A lossless song that becomes m4a stays lossless (Apple Lossless). The converted file replaces the original. A type without a rule is never touched.',
    check: (rule) =>
      parseRule(rule, DEFAULT_AUDIO_FORMAT)
        ? undefined
        : `"${rule}" is not a rule: write a file type or *, then =type and ffmpeg options if you want them (ogg=mp3 -b:a 256k)`,
  },
  {
    key: "tabOrder",
    type: "list",
    default: [],
    description:
      "Tabs shown first, in this order. The rest follow: YouTube, SoundCloud and Spotify, then your own A to Z.",
  },
  {
    key: "tabRules",
    type: "list",
    default: [],
    description:
      'Your own tabs, one rule each: "<tab>=artist:<name>" shows every song by that artist under that tab. title: and folder: work the same way, | goes between several names and * stands for anything. No file moves.',
    check: (rule) =>
      parseTabRule(rule)
        ? undefined
        : `"${rule}" is not a rule: write "<tab>=artist:<name>", with title: or folder: in place of artist: if you like`,
  },
  {
    key: "parallelDownloads",
    type: "int",
    default: DEFAULT_PARALLEL_DOWNLOADS,
    min: 1,
    max: MAX_PARALLEL_DOWNLOADS,
    description: "How many songs download at once.",
  },
];

export type Parsed = { ok: true; value: unknown } | { ok: false; why: string };

/** A list without repeats, compared without regard to case; the first spelling stays. */
function unique(words: string[]): string[] {
  const seen = new Set<string>();
  return words.filter((w) => !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
}

const TRUE = new Set(["true", "on", "yes", "1"]);
const FALSE = new Set(["false", "off", "no", "0"]);

/** Turn what was typed after `config set <key>` into a stored value. */
export function parseSetting(def: Setting, raw: string[]): Parsed {
  const words = raw.map((r) => r.trim()).filter((r) => r !== "");
  if (words.length === 0) {
    return { ok: false, why: `${def.key} needs a value (unset clears it)` };
  }
  if (def.type === "list") {
    const bad = def.check && words.map(def.check).find((why) => why !== undefined);
    if (bad) return { ok: false, why: bad };
    return { ok: true, value: unique(words) };
  }
  if (words.length > 1) {
    return { ok: false, why: `${def.key} takes one value (quote it if it has spaces)` };
  }
  const w = words[0]!;
  switch (def.type) {
    case "bool":
      if (TRUE.has(w.toLowerCase())) return { ok: true, value: true };
      if (FALSE.has(w.toLowerCase())) return { ok: true, value: false };
      return { ok: false, why: `${def.key} is true or false` };
    case "int": {
      const n = Number(w);
      return Number.isInteger(n) && n >= def.min! && n <= def.max!
        ? { ok: true, value: n }
        : { ok: false, why: `${def.key} is a whole number from ${def.min} to ${def.max}` };
    }
    case "enum": {
      const v = def.values!.find((x) => x === w.toLowerCase());
      return v
        ? { ok: true, value: v }
        : { ok: false, why: `${def.key} is one of ${def.values!.join(", ")}` };
    }
    case "path":
      // Explorer's "Copy as path" wraps the path in quotes, and PowerShell
      // and cmd pass a ~ on as it is.
      return { ok: true, value: path.resolve(expandTilde(w.replace(/^"(.*)"$/, "$1"))) };
    case "handle": {
      const h = persistableHandle(def.source!, w);
      return h === undefined
        ? { ok: false, why: `${def.key}: "${w}" is not a handle` }
        : { ok: true, value: h };
    }
  }
}

function show(value: unknown): string {
  if (value === undefined) return "(not set)";
  if (!Array.isArray(value)) return String(value);
  return value.length === 0
    ? "(none)"
    : value.map((v) => (/\s/.test(String(v)) ? `"${v}"` : String(v))).join(" ");
}

export interface ConfigDeps {
  file: string;
  out: (line: string) => void;
  note: (line: string) => void;
}

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

export async function runConfig(
  cmd: ConfigCommand,
  deps: ConfigDeps = {
    file: configFile,
    out: (line) => process.stdout.write(`${line}\n`),
    note: (line) => process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  try {
    return await configure(cmd, deps);
  } catch (e) {
    // A file a hand edit broke, or one that could not be written.
    deps.note(`soundcli: ${e instanceof Error ? e.message : String(e)}`);
    return EXIT_FAILED;
  }
}

async function configure(cmd: ConfigCommand, deps: ConfigDeps): Promise<number> {
  if (cmd.action === "path") {
    deps.out(deps.file);
    return EXIT_OK;
  }

  if (cmd.action === "list") {
    const config = await loadConfig(deps.file, true);
    for (const def of SETTINGS) {
      const value = config[def.key] ?? def.default;
      if (cmd.json) {
        const { key, type, values, min, max, description } = def;
        deps.out(
          JSON.stringify({
            key,
            value: value ?? null,
            default: def.default ?? null,
            type,
            values,
            min,
            max,
            description,
          }),
        );
        continue;
      }
      const isDefault = JSON.stringify(value) === JSON.stringify(def.default);
      deps.out(`${def.key} = ${show(value)}${isDefault ? "" : `  (default ${show(def.default)})`}`);
      const allowed = def.values
        ? ` (${def.values.join(", ")})`
        : def.min !== undefined
          ? ` (${def.min} to ${def.max})`
          : "";
      deps.out(`    ${def.description}${allowed}`);
    }
    return EXIT_OK;
  }

  const def = SETTINGS.find((s) => s.key.toLowerCase() === cmd.key.toLowerCase());
  if (!def) {
    deps.note(`no setting called "${cmd.key}" (sndcli config lists them all)`);
    return EXIT_USAGE;
  }

  if (cmd.action === "get") {
    const value = (await loadConfig(deps.file, true))[def.key] ?? def.default;
    if (cmd.json) deps.out(JSON.stringify(value ?? null));
    else if (Array.isArray(value)) for (const v of value) deps.out(String(v));
    else if (value !== undefined) deps.out(String(value));
    return EXIT_OK;
  }

  if (cmd.action === "unset") {
    // An undefined key is left out of the file, so the default applies again.
    await patchConfig((c) => ({ ...c, [def.key]: undefined }), deps.file);
    deps.out(`${def.key} = ${show(def.default)}  (default)`);
    return EXIT_OK;
  }

  if (cmd.action !== "set" && def.type !== "list") {
    deps.note(`${def.key} holds one value: use config set`);
    return EXIT_USAGE;
  }
  const parsed = parseSetting(def, cmd.values);
  if (!parsed.ok) {
    deps.note(parsed.why);
    return EXIT_USAGE;
  }
  // add and remove work on the list as it is on disk at the moment of the write.
  const updated = await patchConfig((c) => {
    const given = parsed.value as string[];
    const have = (c[def.key] ?? def.default) as string[];
    const drop = new Set(cmd.action === "remove" ? given.map((g) => g.toLowerCase()) : []);
    const value =
      cmd.action === "add"
        ? unique([...have, ...given])
        : cmd.action === "remove"
          ? have.filter((h) => !drop.has(h.toLowerCase()))
          : parsed.value;
    return { ...c, [def.key]: value };
  }, deps.file);
  deps.out(`${def.key} = ${show(updated[def.key])}`);
  return EXIT_OK;
}
