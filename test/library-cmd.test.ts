import { describe, it, expect } from "vitest";
import os from "node:os";
import path from "node:path";
import { runLibrary } from "../src/cli/library-cmd";
import { defaultConfig } from "../src/config/config";
import type { Track } from "../src/library/types";

const dir = path.join(os.tmpdir(), "lib");

function song(id: string, artist: string, title: string, ...segs: string[]): Track {
  return {
    id: `soundcloud:${id}`,
    source: "soundcloud",
    sourceTrackId: id,
    title,
    artist,
    filePath: path.join(dir, ...segs),
    addedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A song added by hand, which belongs to no platform. */
const added: Track = {
  ...song("4", "Tidewater", "Zebra Tapes", "FLAC", "Zebra Tapes.m4a"),
  id: "local:4",
  source: "local",
  durationSec: 200.4,
  lossless: true,
};

const tracks = [
  song("1", "Tidewater", "Salt Lines", "SoundCloud", "aurora", "Likes", "Tidewater - Salt Lines.m4a"),
  song("2", "lumen", "Night Drive", "SoundCloud", "aurora", "Likes", "lumen - Night Drive.m4a"),
  song("3", "Lumen Archives", "Glass Hours", "FLAC", "Glass Hours.flac"),
];

async function run(json: boolean, tabRules?: string[], list = tracks): Promise<string[]> {
  let text = "";
  const config = { ...defaultConfig, libraryDir: dir, tabRules };
  await runLibrary(json, { load: async () => ({ tracks: list, config }), out: (t) => (text += t) });
  return text.trimEnd().split("\n");
}

describe("sndcli library", () => {
  it("lists every song by tab, then artist", async () => {
    expect(await run(false)).toEqual([
      "SoundCloud\tlumen\tNight Drive",
      "SoundCloud\tLumen Archives\tGlass Hours",
      "SoundCloud\tTidewater\tSalt Lines",
    ]);
  });

  it("prints one object per song, with the tab a rule gives it", async () => {
    const rows = (await run(true, ["Lumen=artist:lumen|lumen archives"])).map((l) => JSON.parse(l));
    expect(rows.map((r) => `${r.tab}: ${r.artist}`)).toEqual([
      "SoundCloud: Tidewater",
      "Lumen: lumen",
      "Lumen: Lumen Archives",
    ]);
    expect(rows[2]).toMatchObject({
      id: "soundcloud:3",
      title: "Glass Hours",
      path: path.join("FLAC", "Glass Hours.flac"),
    });
  });

  it("lists a song with no tab last, with its length and whether it is lossless", async () => {
    expect((await run(false, undefined, [added, ...tracks])).at(-1)).toBe("-\tTidewater\tZebra Tapes");
    const last = JSON.parse((await run(true, undefined, [added, ...tracks])).at(-1)!);
    expect(last).toMatchObject({ id: "local:4", seconds: 200, lossless: true });
    expect("tab" in last).toBe(false);
  });
});
