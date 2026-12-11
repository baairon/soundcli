import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCliArgs } from "../src/cli/args";
import { SETTINGS, parseSetting, runConfig, type ConfigDeps } from "../src/cli/config-cmd";
import { changedKeys, loadConfig, patchConfig } from "../src/config/config";

let dir: string;
let file: string;
let out: string[];
let notes: string[];
let deps: ConfigDeps;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-config-"));
  file = path.join(dir, "config.json");
  await fs.writeFile(
    file,
    JSON.stringify({
      libraryDir: path.join(dir, "music"),
      firstRunComplete: true,
      soundcloudHandle: "lumen",
    }),
  );
  out = [];
  notes = [];
  deps = { file, out: (l) => out.push(l), note: (l) => notes.push(l) };
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const cmd = (...argv: string[]) => {
  const c = parseCliArgs(["config", ...argv]);
  if (c.kind !== "config") throw new Error(`not a config command: ${JSON.stringify(c)}`);
  return c;
};

const def = (key: string) => SETTINGS.find((s) => s.key === key)!;

describe("parseCliArgs config", () => {
  it("lists by default and reads --json anywhere", () => {
    expect(parseCliArgs(["config"])).toEqual({ kind: "config", action: "list", json: false });
    expect(parseCliArgs(["config", "get", "audioFormat", "--json"])).toEqual({
      kind: "config",
      action: "get",
      key: "audioFormat",
      json: true,
    });
  });

  it("takes every word after the key as a value", () => {
    expect(parseCliArgs(["config", "set", "tabOrder", "DJ Sets", "FLAC"])).toEqual({
      kind: "config",
      action: "set",
      key: "tabOrder",
      values: ["DJ Sets", "FLAC"],
    });
  });

  it("reads add, remove and the library listing", () => {
    expect(parseCliArgs(["config", "add", "tabRules", "Lumen=artist:lumen"])).toEqual({
      kind: "config",
      action: "add",
      key: "tabRules",
      values: ["Lumen=artist:lumen"],
    });
    expect(parseCliArgs(["library", "--json"])).toEqual({ kind: "library", json: true });
    expect(parseCliArgs(["library", "nope"])).toMatchObject({ kind: "invalid", in: "library" });
    expect(parseCliArgs(["library", "--help"])).toEqual({ kind: "help" });
  });

  it("rejects an unknown action or a missing key as a usage error", () => {
    expect(parseCliArgs(["config", "frob"])).toMatchObject({ kind: "invalid", in: "config" });
    expect(parseCliArgs(["config", "get"])).toMatchObject({ kind: "invalid", in: "config" });
  });
});

describe("parseSetting", () => {
  it("checks each type", () => {
    expect(parseSetting(def("parallelDownloads"), ["4"])).toEqual({ ok: true, value: 4 });
    expect(parseSetting(def("parallelDownloads"), ["40"]).ok).toBe(false);
    expect(parseSetting(def("ytdlpAutoUpdate"), ["off"])).toEqual({ ok: true, value: false });
    expect(parseSetting(def("audioFormat"), ["OPUS"])).toEqual({ ok: true, value: "opus" });
    expect(parseSetting(def("audioFormat"), ["flac"]).ok).toBe(false);
    expect(parseSetting(def("tabOrder"), ["FLAC", "DJ Sets", "flac"])).toEqual({
      ok: true,
      value: ["FLAC", "DJ Sets"],
    });
    expect(parseSetting(def("convertRules"), ["mp3", "flac=m4a -c:a alac"])).toEqual({
      ok: true,
      value: ["mp3", "flac=m4a -c:a alac"],
    });
    expect(parseSetting(def("convertRules"), ["doc=m4a"]).ok).toBe(false);
    expect(parseSetting(def("tabRules"), ["Lumen=artist:lumen|aurora"]).ok).toBe(true);
    expect(parseSetting(def("tabRules"), ["Lumen"]).ok).toBe(false);
    expect(parseSetting(def("soundcloudHandle"), ["https://soundcloud.com/aurora"])).toEqual({
      ok: true,
      value: "aurora",
    });
  });

  it("needs a value, and one value for a scalar", () => {
    expect(parseSetting(def("audioFormat"), []).ok).toBe(false);
    expect(parseSetting(def("audioFormat"), ["m4a", "mp3"]).ok).toBe(false);
  });

  it("reads a ~ the shell left alone as the home folder", () => {
    expect(parseSetting(def("libraryDir"), ["~/Music/Lumen"])).toEqual({
      ok: true,
      value: path.join(os.homedir(), "Music", "Lumen"),
    });
  });
});

describe("runConfig", () => {
  it("sets, gets and unsets a value on disk, keeping the other keys", async () => {
    expect(await runConfig(cmd("set", "parallelDownloads", "5"), deps)).toBe(0);
    const cfg = await loadConfig(file);
    expect(cfg.parallelDownloads).toBe(5);
    expect(cfg.soundcloudHandle).toBe("lumen");

    out = [];
    expect(await runConfig(cmd("get", "parallelDownloads"), deps)).toBe(0);
    expect(out).toEqual(["5"]);
    expect(await runConfig(cmd("unset", "parallelDownloads"), deps)).toBe(0);
    expect((await loadConfig(file)).parallelDownloads).toBeUndefined();
  });

  it("adds to a list and takes from it, leaving the other entries", async () => {
    await runConfig(cmd("add", "tabRules", "Lumen=artist:lumen"), deps);
    await runConfig(cmd("add", "tabRules", "Live=title:*live*", "lumen=ARTIST:lumen"), deps);
    expect((await loadConfig(file)).tabRules).toEqual(["Lumen=artist:lumen", "Live=title:*live*"]);
    await runConfig(cmd("remove", "tabRules", "Lumen=artist:lumen"), deps);
    expect((await loadConfig(file)).tabRules).toEqual(["Live=title:*live*"]);

    // A list that was never set starts empty, and a rule is checked first.
    await runConfig(cmd("add", "convertRules", "*=m4a", "ogg=mp3 -b:a 256k"), deps);
    expect((await loadConfig(file)).convertRules).toEqual(["*=m4a", "ogg=mp3 -b:a 256k"]);
    expect(await runConfig(cmd("add", "convertRules", "mp3=*"), deps)).toBe(2);
    expect(await runConfig(cmd("add", "audioFormat", "mp3"), deps)).toBe(2);
  });

  it("exits 2 on an unknown key or a bad value", async () => {
    expect(await runConfig(cmd("get", "nope"), deps)).toBe(2);
    expect(notes[0]).toContain('"nope"');
    expect(await runConfig(cmd("set", "parallelDownloads", "abc"), deps)).toBe(2);
  });

  it("lists every setting as JSON with its value and default", async () => {
    await runConfig(cmd("--json"), deps);
    const rows = out.map((l) => JSON.parse(l) as { key: string; value: unknown; default: unknown });
    expect(rows.map((r) => r.key)).toEqual(SETTINGS.map((s) => s.key));
    expect(rows.find((r) => r.key === "audioFormat")).toMatchObject({ value: "m4a", default: "m4a" });
    expect(rows.find((r) => r.key === "soundcloudHandle")).toMatchObject({ value: "lumen", default: null });
  });
});

describe("loadConfig", () => {
  it("falls back to the default for a hand-edited key of the wrong shape", async () => {
    await fs.writeFile(
      file,
      JSON.stringify({ libraryDir: dir, tabOrder: "FLAC", convertRules: [1], parallelDownloads: "5" }),
    );
    const cfg = await loadConfig(file);
    expect(cfg.libraryDir).toBe(dir);
    expect([cfg.tabOrder, cfg.convertRules, cfg.parallelDownloads]).toEqual([undefined, undefined, undefined]);
  });

  it("reads a file saved with a byte order mark", async () => {
    await fs.writeFile(file, `\uFEFF${JSON.stringify({ libraryDir: dir, soundcloudHandle: "lumen" })}`);
    expect((await loadConfig(file)).soundcloudHandle).toBe("lumen");
  });

  it("leaves a file that will not parse alone and says so", async () => {
    const broken = `{ "libraryDir": "${dir.replace(/\\/g, "\\\\")}", "soundcloudHandle": "lumen",, }`;
    await fs.writeFile(file, broken);
    expect(await runConfig(cmd("set", "audioFormat", "mp3"), deps)).toBe(1);
    expect(await runConfig(cmd(), deps)).toBe(1);
    expect(notes[0]).toContain("is not valid JSON");
    expect(out).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe(broken);
    expect(await runConfig(cmd("path"), deps)).toBe(0);
  });
});

describe("patchConfig", () => {
  it("merges a dashboard's change into what is on disk now", async () => {
    const seen = await loadConfig(file);
    // Another process changes something after the dashboard read the file.
    await patchConfig((c) => ({ ...c, parallelDownloads: 6 }), file);
    const edited = { ...seen, audioFormat: "opus" as const, soundcloudHandle: undefined };
    await patchConfig((disk) => ({ ...disk, ...changedKeys(seen, edited) }), file);
    const now = await loadConfig(file);
    expect(now.audioFormat).toBe("opus");
    expect(now.parallelDownloads).toBe(6);
    // A key the dashboard cleared is gone from the file.
    expect(now.soundcloudHandle).toBeUndefined();
  });
});
