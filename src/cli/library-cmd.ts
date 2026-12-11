// `sndcli library`: every song as soundcli shows it, for a person or an agent
// sorting the collection into tabs. It only reads the index, so it is safe
// beside an open dashboard.

import path from "node:path";
import { loadConfig, type Config } from "../config/config";
import { buildCategories, OTHER } from "../library/categories";
import { Library } from "../library/library";
import type { Track } from "../library/types";

export interface LibraryDeps {
  load: () => Promise<{ tracks: Track[]; config: Config }>;
  out: (text: string) => void;
}

const byName = (a = "", b = ""): number => a.localeCompare(b, undefined, { sensitivity: "base" });

/** Print every song, by tab, then artist, then title. */
export async function runLibrary(
  json: boolean,
  deps: LibraryDeps = {
    load: async () => {
      const [config, library] = await Promise.all([loadConfig(), Library.load()]);
      return { config, tracks: library.all() };
    },
    out: (text) => process.stdout.write(text),
  },
): Promise<number> {
  const { tracks, config } = await deps.load();
  const cats = buildCategories(tracks, config.libraryDir, config.tabOrder, config.tabRules);
  // Tab order, with the songs that have no tab last.
  const rank = (t: Track): number => (cats.tabs.indexOf(cats.of(t)) + 1 || cats.tabs.length + 1);
  const rows = [...tracks]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        byName(a.artist, b.artist) ||
        byName(a.title, b.title),
    )
    .map((t) => ({
      id: t.id,
      // A song with no tab of its own (it shows under All) has no tab here.
      tab: cats.of(t) === OTHER ? undefined : cats.label(cats.of(t)),
      artist: t.artist,
      title: t.title,
      playlist: t.playlist,
      path: path.relative(config.libraryDir, t.filePath),
      seconds: t.durationSec === undefined ? undefined : Math.round(t.durationSec),
      lossless: t.lossless,
    }));
  // One write, so a long list reaches a pipe whole.
  deps.out(
    rows
      .map((r) => (json ? JSON.stringify(r) : [r.tab ?? "-", r.artist ?? "-", r.title].join("\t")) + "\n")
      .join(""),
  );
  return 0;
}
