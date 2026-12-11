// Tiny argv parser for the few things soundcli accepts beyond "just open the
// dashboard". Kept as a pure function so it's trivially testable.

/** The commands that run with no dashboard (see cli/headless). */
export type HeadlessVerb = "add" | "watch" | "unwatch" | "sync";

export type CliCommand =
  | { kind: "version" }
  | { kind: "help" }
  | { kind: "run"; initialAdd?: string }
  /** Download with no dashboard. */
  | { kind: "add"; links: string[]; all: boolean; json: boolean; into?: string }
  /** Remember links to keep current; with none, list what is watched. */
  | { kind: "watch"; links: string[]; all: boolean; into?: string }
  | { kind: "unwatch"; links: string[] }
  /** Download what is new on every watched link. */
  | { kind: "sync"; json: boolean }
  /** Read or change settings (see cli/config-cmd). */
  | { kind: "config"; action: "list"; json: boolean }
  | { kind: "config"; action: "get"; key: string; json: boolean }
  | { kind: "config"; action: "set" | "add" | "remove"; key: string; values: string[] }
  | { kind: "config"; action: "unset"; key: string }
  | { kind: "config"; action: "path" }
  /** List every song (see cli/library-cmd). */
  | { kind: "library"; json: boolean }
  /**
   * `in` marks a mistake inside a command, which exits 2 like its other usage
   * errors. `why` says what was wrong when the argument alone would not.
   */
  | { kind: "invalid"; arg: string; in?: HeadlessVerb | "config" | "library"; why?: string };

/** Which flags a headless command reads; anything else is a usage error. */
const FLAGS: Record<HeadlessVerb, readonly string[]> = {
  add: ["--all", "--json", "--into"],
  watch: ["--all", "--into"],
  unwatch: [],
  sync: ["--json"],
};

function parseHeadless(verb: HeadlessVerb, rest: string[]): CliCommand {
  const links: string[] = [];
  let all = false;
  let json = false;
  let into: string | undefined;
  const wrong = (arg: string, why?: string): CliCommand => ({
    kind: "invalid",
    arg,
    in: verb,
    ...(why ? { why } : {}),
  });

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    const flag = a.startsWith("--into=") ? "--into" : a;
    if (a.startsWith("-") && !FLAGS[verb].includes(flag)) return wrong(a);
    if (a === "--all") all = true;
    else if (a === "--json") json = true;
    else if (flag === "--into") {
      const value = (a === "--into" ? rest[++i] : a.slice("--into=".length))?.trim();
      // A name, not a route: the folder lives inside the user's own collection.
      if (!value || /^-|[\\/]|^\.+$/.test(value)) {
        return wrong("--into", "--into needs a folder name, not a path");
      }
      into = value;
    } else links.push(a);
  }

  if (verb === "sync") {
    return links.length > 0 ? wrong(links[0]!) : { kind: "sync", json };
  }
  if (verb === "watch") return { kind: "watch", links, all, ...(into ? { into } : {}) };
  // Neither has anything to do without a link.
  if (links.length === 0) return wrong(verb, `${verb} needs at least one link`);
  if (verb === "unwatch") return { kind: "unwatch", links };
  return { kind: "add", links, all, json, ...(into ? { into } : {}) };
}

function parseConfig(rest: string[]): CliCommand {
  const wrong = (arg: string, why?: string): CliCommand => ({
    kind: "invalid",
    arg,
    in: "config",
    ...(why ? { why } : {}),
  });
  if (rest.includes("--help") || rest.includes("-h")) return { kind: "help" };
  const json = rest.includes("--json");
  const [action = "list", key, ...values] = rest.filter((a) => a !== "--json");
  switch (action) {
    case "list":
      return key ? wrong(key) : { kind: "config", action, json };
    case "path":
      return key ? wrong(key) : { kind: "config", action };
    case "get":
    case "unset":
      if (!key) return wrong(action, `config ${action} needs a key`);
      if (values.length > 0) return wrong(values[0]!);
      return action === "get"
        ? { kind: "config", action, key, json }
        : { kind: "config", action, key };
    case "set":
    case "add":
    case "remove":
      if (!key) return wrong(action, `config ${action} needs a key and a value`);
      return { kind: "config", action, key, values };
    default:
      return wrong(action, `config has list, get, set, add, remove, unset and path, not "${action}"`);
  }
}

export function parseCliArgs(argv: string[]): CliCommand {
  const args = argv.filter((a) => a.trim() !== "");
  if (args.length === 0) return { kind: "run" };
  const verb = args[0]!;
  if (verb === "config") return parseConfig(args.slice(1));
  if (verb === "library") {
    if (args.includes("--help") || args.includes("-h")) return { kind: "help" };
    const bad = args.slice(1).find((a) => a !== "--json");
    return bad
      ? { kind: "invalid", arg: bad, in: "library", why: `library takes only --json, not "${bad}"` }
      : { kind: "library", json: args.includes("--json") };
  }
  if (verb === "add" || verb === "watch" || verb === "unwatch" || verb === "sync") {
    return parseHeadless(verb, args.slice(1));
  }
  if (args.length > 1) return { kind: "invalid", arg: args[1]! };
  const a = args[0]!;
  if (a === "--version" || a === "-v") return { kind: "version" };
  if (a === "--help" || a === "-h") return { kind: "help" };
  if (a.startsWith("-")) return { kind: "invalid", arg: a };
  // A link or handle: jump straight into downloading it.
  return { kind: "run", initialAdd: a };
}

export const HELP_TEXT = `soundcli, own your music

usage
  sndcli                    open the dashboard
  sndcli <link>             download that song on launch
  sndcli add <link>...      download with no dashboard, then exit
  sndcli watch <link>...    remember a link, to keep it current
  sndcli sync               download what is new on every watched link
  sndcli config             list every setting, with its value and default
  sndcli library            list every song with its tab, artist and title
  sndcli --version          print the version
  sndcli --help             print this

add
  <link>                    a song, playlist, set, album or SoundCloud likes,
                            or an artist's uploads (.../tracks, .../videos)
  --all                     take every playlist on a profile link
  --into <folder>           save into this folder of your own collection
  --json                    one JSON object per line: link, track, handoff, done
  hands the links over when soundcli is already open

watch
  <link>... [--into <folder>] [--all]
                            what is there today is left alone; sync takes
                            only what appears after. add takes the rest
  sndcli watch              list what is watched
  sndcli unwatch <link>...  stop watching; saved files stay
  sndcli sync [--json]      same output and exit codes as add

config
  sndcli config [--json]    every setting, its value, default and meaning
  sndcli config get <key>   print one setting
  sndcli config set <key> <value>...
                            change one; a list takes several values
  sndcli config add <key> <value>...
  sndcli config remove <key> <value>...
                            add to a list setting, or take from it
  sndcli config unset <key> back to the default
  sndcli config path        where the config file is

tabs
  sndcli config add tabRules "<tab>=artist:<name>"
                            a tab of your own: every song by that artist.
                            title: and folder: work the same way, | goes
                            between several names and * stands for anything
  sndcli config set tabOrder <tab>...
                            the tabs to show first

convert
  sndcli config add convertRules "<type>=<type>"
                            what a song you add yourself becomes: flac=m4a,
                            or * for every type. nothing is converted
                            without a rule, and lossless stays lossless in m4a

library
  sndcli library [--json]   every song, by tab then artist; --json prints one
                            object per song: id, tab, artist, title, playlist,
                            path, seconds, lossless

add and sync exit with
  0     done, or handed over
  1     something failed that another try could fix
  2     the command was wrong
  75    stopped early with the queue saved: run it again later
  130   ctrl-c
  143   killed by another program

tip: quote links that contain & (e.g. "https://...?list=...")
tip: in PowerShell, put spaces around | ("<tab>=artist:<name> | <name>")
tip: run "sndcli sync" from Task Scheduler, cron or launchd
tip: songs you put in the music folder yourself are picked up when the
     dashboard opens, or when add or sync runs
`;
