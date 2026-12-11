// The library's tabs. There are four to begin with: All, and one for each
// platform a song came from. Every other tab is made by a rule in the
// `tabRules` setting, from a song's artist, title or folder.
// Display only: no file moves, and a track's `source` (its identity) never
// changes.

import path from "node:path";
import { detectInput } from "../sources/detect";
import { SOURCE_LABELS, type SourceId, type Track } from "./types";

/** A platform id, `tab:<a rule's tab, lowercased>`, or OTHER. */
export type CategoryKey = string;

/** Songs with no tab of their own. They show under All only. */
export const OTHER: CategoryKey = "other";

/** The tabs every library has, in the order they have always shown. */
const PLATFORMS: readonly SourceId[] = ["youtube", "soundcloud", "spotify"];

const PLATFORM_BY_NAME = new Map<string, SourceId>(
  PLATFORMS.map((id) => [SOURCE_LABELS[id].toLowerCase(), id]),
);

const isPlatform = (key: string): key is SourceId =>
  (PLATFORMS as readonly string[]).includes(key);

/** The tab a name stands for: a platform's own, or a rule's. */
function keyForName(name: string): CategoryKey {
  const lower = name.trim().toLowerCase();
  return PLATFORM_BY_NAME.get(lower) ?? `tab:${lower}`;
}

/** A file's folder inside the music folder, `/` between its parts. Undefined outside it. */
function folderOf(t: Track, libraryDir: string | undefined): string | undefined {
  if (!libraryDir) return undefined;
  const rel = path.relative(libraryDir, path.dirname(t.filePath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

/**
 * The platform a track shows under: the platform folder its file sits in,
 * else the platform it was downloaded from (a pasted link counts by its
 * address). A song that came from no platform, one added by hand, is OTHER.
 */
export function categoryOf(t: Track, libraryDir: string | undefined): CategoryKey {
  const top = folderOf(t, libraryDir)?.split("/")[0]?.toLowerCase();
  const byFolder = top ? PLATFORM_BY_NAME.get(top) : undefined;
  if (byFolder) return byFolder;
  if (isPlatform(t.source)) return t.source;
  const linked = detectInput(t.webpageUrl ?? "")?.source;
  return linked && isPlatform(linked) ? linked : OTHER;
}

/** Songs whose artist, title or folder matches show under `tab`. */
export interface TabRule {
  tab: string;
  field: "artist" | "title" | "folder";
  match: RegExp;
}

/**
 * Read one rule, as in `<tab>=artist:<name>|<name>`: the tab, then the
 * field and the names it may be, `|` between them. A whole name is compared,
 * without regard to case, and `*` stands for anything: `title:*live*` takes
 * every title holding "live". A folder is its path inside the music folder
 * (`FLAC`, `SoundCloud/yourname`) and takes everything under it too. Null
 * when the line is not a rule.
 */
export function parseTabRule(line: string): TabRule | null {
  const m = /^(.+?)\s*=\s*(artist|title|folder)\s*:(.+)$/i.exec(line.trim());
  if (!m) return null;
  const field = m[2]!.toLowerCase() as TabRule["field"];
  const names = m[3]!
    .split("|")
    .map((name) => name.trim())
    .map((name) => (field === "folder" ? name.replace(/\\/g, "/").replace(/\/+$/, "") : name))
    .filter((name) => name !== "")
    .map((name) =>
      name
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*"),
    );
  if (names.length === 0) return null;
  return {
    tab: m[1]!.trim(),
    field,
    match: new RegExp(`^(?:${names.join("|")})${field === "folder" ? "(?:/.*)?" : ""}$`, "i"),
  };
}

export interface Categories {
  /** The tab of one track, or OTHER. */
  of: (t: Track) => CategoryKey;
  /** The name a tab shows: the platform's, or the one its rule gives it. */
  label: (key: CategoryKey) => string;
  /** Every tab that holds a track, in display order. OTHER is never one. */
  tabs: CategoryKey[];
  /** Songs per tab. */
  count: (key: CategoryKey) => number;
}

/**
 * The tabs for a set of tracks. The first of `rules` (the `tabRules` setting)
 * a song matches decides its tab; a song no rule takes shows under its
 * platform. Order: the tabs named in `order` (the `tabOrder` setting, matched
 * without regard to case), then the platforms, then the rules' tabs A to Z.
 */
export function buildCategories(
  tracks: Track[],
  libraryDir: string | undefined,
  order: readonly string[] = [],
  rules: readonly string[] = [],
): Categories {
  const tabRules = rules.map(parseTabRule).filter((r) => r !== null);
  const valueOf = (t: Track, field: TabRule["field"]): string =>
    field === "folder" ? (folderOf(t, libraryDir) ?? "") : (t[field] ?? "").trim();

  const keyOf = new Map<string, CategoryKey>();
  const spelled = new Map<CategoryKey, string>();
  const counts = new Map<CategoryKey, number>();
  for (const t of tracks) {
    const rule = tabRules.find((r) => r.match.test(valueOf(t, r.field)));
    const key = rule ? keyForName(rule.tab) : categoryOf(t, libraryDir);
    keyOf.set(t.id, key);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (rule && !spelled.has(key)) spelled.set(key, rule.tab);
  }

  const label = (key: CategoryKey): string =>
    isPlatform(key)
      ? SOURCE_LABELS[key]
      : key === OTHER
        ? "Other"
        : (spelled.get(key) ?? key.slice("tab:".length));

  const asked = order.map(keyForName);
  const rank = (k: CategoryKey): number => {
    const i = asked.indexOf(k);
    if (i >= 0) return i;
    return asked.length + (isPlatform(k) ? PLATFORMS.indexOf(k) : PLATFORMS.length);
  };
  const tabs = [...counts.keys()]
    .filter((k) => k !== OTHER)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        label(a).localeCompare(label(b), undefined, { sensitivity: "base" }),
    );

  return {
    of: (t) => keyOf.get(t.id) ?? categoryOf(t, libraryDir),
    label,
    tabs,
    count: (key) => counts.get(key) ?? 0,
  };
}
