import { describe, it, expect, vi } from "vitest";
import { render } from "ink-testing-library";
import * as ytdlp from "../src/ytdlp/ytdlp";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReactNode } from "react";
import { Box } from "ink";
import { StoreContext, type Store } from "../src/ui/store";
import { defaultConfig, loadConfig, type Config } from "../src/config/config";
import { Library } from "../src/library/library";
import type { Track } from "../src/library/types";
import { DownloadQueue, type QueueItem } from "../src/download/queue";
import { FakeQueue, asQueue, makeFakeLibrary } from "../scripts/fake-data";
import { autoConvertAdded } from "../src/library/auto-convert";
import { changedOnDisk } from "../src/ui/App";
import { Playback } from "../src/player/playback";
import { PlayHistory } from "../src/player/history";
import { Library as LibrarySection } from "../src/ui/sections/Library";
import { Download, PlaylistPicker } from "../src/ui/sections/Download";
import { Playlists } from "../src/ui/sections/Playlists";
import { History as HistorySection } from "../src/ui/sections/History";
import { Settings } from "../src/ui/sections/Settings";
import { ICON } from "../src/ui/theme";
import { Sidebar } from "../src/ui/components/Sidebar";
import { SongList } from "../src/ui/components/SongList";
import { tabWindow } from "../src/ui/components/SourceTabs";
import { TextField } from "../src/ui/components/TextField";
import { NowPlayingBar } from "../src/ui/components/NowPlayingBar";
import { HelpOverlay } from "../src/ui/components/HelpOverlay";
import { Welcome } from "../src/ui/views/Welcome";

function makeStore(overrides?: Partial<Store>): Store {
  const config = { ...defaultConfig };
  const library = Library.empty();
  const queue = new DownloadQueue(config, library);
  return {
    config,
    setConfig: () => {},
    library,
    binaries: { ffmpeg: "", ffprobe: "", ytDlp: "", mpv: null },
    queue,
    playback: new Playback(null, () => {}),
    history: PlayHistory.empty(),
    section: "library",
    setSection: () => {},
    region: "content",
    setRegion: () => {},
    captureMode: "none",
    setCaptureMode: () => {},
    playlistsDepth: "sets",
    setPlaylistsDepth: () => {},
    pendingSearch: false,
    setPendingSearch: () => {},
    pendingAdd: null,
    setPendingAdd: () => {},
    mpvStatus: null,
    listRows: 10,
    compact: false,
    contentWidth: 48,
    cols: 80,
    rows: 24,
    playTrack: () => {},
    ...overrides,
  };
}

function wrap(node: ReactNode, store: Store) {
  return <StoreContext.Provider value={store}>{node}</StoreContext.Provider>;
}

/** One macrotask: lets Ink attach useInput handlers / flush a state update. */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/** Ink buffers a lone ESC for ~20ms before emitting it; wait that out in tests. */
const escTick = () => new Promise<void>((r) => setTimeout(r, 25));

const DOWN = "\u001b[B";
const ESC = "\u001b";

const HOME = `${ESC}[H`;
const END = `${ESC}[F`;

describe("single-page sections render", () => {
  it("library shows the empty state", () => {
    const { lastFrame } = render(wrap(<LibrarySection />, makeStore()));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Library");
    expect(frame).toContain("Nothing here yet");
  });

  it("library drops the idle search hint when compact, keeps it otherwise", () => {
    const full = render(
      wrap(<LibrarySection />, makeStore({ library: makeFakeLibrary() })),
    );
    expect(full.lastFrame() ?? "").toContain("Press / to search…");

    const tight = render(
      wrap(
        <LibrarySection />,
        makeStore({ library: makeFakeLibrary(), compact: true }),
      ),
    );
    expect(tight.lastFrame() ?? "").not.toContain("Press / to search…");
  });

  it("download shows the source picker when nothing is queued", () => {
    const { lastFrame } = render(wrap(<Download />, makeStore()));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Download");
    expect(frame).toContain("everything stays local");
    expect(frame).toContain("YouTube");
  });

  it("settings shows the music folder and the format", () => {
    const store = makeStore();
    const { lastFrame } = render(wrap(<Settings />, store));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Open music folder");
    expect(frame).toMatch(/Format\s+m4a/);
    // Converting lives behind the Format row now, not on a row of its own.
    expect(frame).not.toContain("Convert library");
  });

  it("settings shows values inline after the label column", () => {
    const store = makeStore({
      region: "content",
      config: { ...defaultConfig, spotifyHandle: "spotify" },
    });
    const { lastFrame } = render(wrap(<Settings />, store));
    const row = (lastFrame() ?? "")
      .split("\n")
      .find((l) => l.includes("Spotify handle"));
    expect(row).toBeDefined();
    expect(row).toMatch(/Spotify handle\s+@spotify/);
  });

  it("library shows the platform tabs, and a tab for each rule", () => {
    const root = path.join(os.tmpdir(), "lib-tabs");
    const at = (id: string, ...segs: string[]): Track => ({
      id: `local:${id}`,
      source: "local",
      sourceTrackId: id,
      title: `Song ${id}`,
      filePath: path.join(root, ...segs),
      addedAt: new Date(2026, 0, 1).toISOString(),
    });
    const library = makeFakeLibrary([
      at("a", "DJ Sets", "Night", "a.mp3"),
      at("b", "FLAC", "b.flac"),
      at("c", "YouTube", "Chill", "c.m4a"),
    ]);
    const frameWith = (tabRules?: string[]) =>
      render(
        wrap(
          <LibrarySection />,
          makeStore({ config: { ...defaultConfig, libraryDir: root, tabRules }, library }),
        ),
      ).lastFrame() ?? "";

    // Hand-added songs get no tab of their own: they are under All.
    const plain = frameWith();
    expect(plain).toMatch(/All 3\s+YouTube 1/);
    expect(plain).not.toMatch(/Local \d|Links \d|DJ Sets \d/);
    expect(frameWith(["DJ Sets=folder:DJ Sets", "FLAC=folder:FLAC"])).toMatch(
      /All 3\s+YouTube 1\s+DJ Sets 1\s+FLAC 1/,
    );
  });

  it("scrolls the tab bar sideways instead of wrapping it", async () => {
    // Six tabs of 10 columns each, 3 between them: 75 in all.
    const widths = [10, 10, 10, 10, 10, 10];
    expect(tabWindow(widths, 0, 80)).toEqual({ start: 0, end: 5 });
    // In 40 columns three fit beside the mark for more on the right.
    expect(tabWindow(widths, 0, 40)).toEqual({ start: 0, end: 2 });
    // The bar stays put while the active tab is in view,
    expect(tabWindow(widths, 2, 40, 0)).toEqual({ start: 0, end: 2 });
    // moves only as far as it must when it is not (a mark on each side now),
    expect(tabWindow(widths, 3, 40, 0)).toEqual({ start: 1, end: 3 });
    expect(tabWindow(widths, 5, 40, 1)).toEqual({ start: 3, end: 5 });
    // and comes back with it.
    expect(tabWindow(widths, 2, 40, 3)).toEqual({ start: 2, end: 4 });
    expect(tabWindow(widths, 0, 40, 3)).toEqual({ start: 0, end: 2 });

    const root = path.join(os.tmpdir(), "lib-wide");
    const names = ["Night Drive", "Glass Hours", "Salt Lines", "Zebra Tapes", "Ember", "Static"];
    const library = makeFakeLibrary(
      names.map((name, i) => ({
        id: `local:${i}`,
        source: "local" as const,
        sourceTrackId: String(i),
        title: `Song ${i}`,
        filePath: path.join(root, name, `${i}.m4a`),
        addedAt: new Date(2026, 0, 1 + i).toISOString(),
      })),
    );
    const tabRules = names.map((name) => `${name}=folder:${name}`);
    const { lastFrame, stdin } = render(
      wrap(
        <LibrarySection />,
        makeStore({
          region: "content",
          config: { ...defaultConfig, libraryDir: root, tabRules },
          library,
        }),
      ),
    );
    const bar = () =>
      (lastFrame() ?? "")
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("All 6") || l.startsWith("‹"));

    // One row in the 48 columns the pane has: every tab that fits whole, its
    // count intact, and a mark for the rest.
    expect(bar()).toBe("All 6   Ember 1   Glass Hours 1 ›");
    // Stepping back from All goes to the last tab, and the bar scrolls to it.
    stdin.write("[");
    await tick();
    expect(bar()).toBe("‹ Salt Lines 1   Static 1   Zebra Tapes 1");
  });

  it("sidebar lists the familiar music-app sections", () => {
    const { lastFrame } = render(
      wrap(<Sidebar />, makeStore({ region: "sidebar" })),
    );
    const frame = lastFrame() ?? "";
    for (const label of [
      "Library",
      "Playlists",
      "History",
      "Download",
      "Settings",
    ]) {
      expect(frame).toContain(label);
    }
  });

  it("now playing bar is honest when the player isn't ready", () => {
    // mpv is absent and no install is running → say so instead of inviting ↵.
    const { lastFrame } = render(wrap(<NowPlayingBar />, makeStore()));
    expect(lastFrame() ?? "").toContain("Player not ready");
  });

  it("now playing bar shows the idle state once the player is ready", () => {
    const store = makeStore();
    const ready = {
      ...store,
      playback: {
        getState: () => ({ ...store.playback.getState(), mpvAvailable: true }),
        on: () => {},
        off: () => {},
      } as unknown as Store["playback"],
    };
    const { lastFrame } = render(wrap(<NowPlayingBar />, ready));
    expect(lastFrame() ?? "").toContain("Nothing playing");
  });

  it("keeps a long playlist name to one line, ahead of its subtitle", async () => {
    const root = path.join(os.tmpdir(), "lib-long");
    const name = "Glass Hours (Deluxe Edition, Remastered With Bonus Tracks)";
    const library = makeFakeLibrary(
      [1, 2].map((n) => ({
        id: `local:${n}`,
        source: "local" as const,
        sourceTrackId: String(n),
        title: `Song ${n}`,
        filePath: path.join(root, name, `${n}.flac`),
        playlist: name,
        durationSec: 200,
        addedAt: new Date(2026, 0, n).toISOString(),
      })),
    );
    const store = makeStore({
      region: "content",
      library,
      config: { ...defaultConfig, libraryDir: root },
    });
    // The pane as wide as the app makes it for this contentWidth.
    const { stdin, lastFrame } = render(
      wrap(<Box width={store.contentWidth + 2}><Playlists /></Box>, store),
    );
    await tick();
    stdin.write("\r");
    await tick();
    const [header, gap] = (lastFrame() ?? "").split("\n");
    expect(header).toMatch(/^Glass Hours \(De.*…\s+2 songs\s+·\s+7 min$/);
    expect(gap).toBe("");
  });

  it("SongList keeps a long group title on one line, with its count", () => {
    const groups = [
      {
        title: `Zebra Tapes / Albums / Live Recordings and Rarities  ${ICON.dot}  2`,
        items: [
          { value: "a", title: "Night Drive" },
          { value: "b", title: "Salt Lines" },
        ],
      },
    ];
    const { lastFrame } = render(
      wrap(
        <Box width={30}>
          <SongList groups={groups} focused onSelect={() => {}} />
        </Box>,
        makeStore(),
      ),
    );
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Zebra Tapes.*….*·  2$/);
  });

  it("SongList truncates long titles to one line each (no two songs on a line)", () => {
    const longTitle =
      "((DEMO))xxplaceholderxx(000fake) a ridiculously long title that must be truncated not wrapped onto the next row";
    const groups = [
      {
        items: [
          { value: "1", title: longTitle, artist: "demoartistone" },
          { value: "2", title: "Sample Title", artist: "demoartisttwo" },
        ],
      },
    ];
    const { lastFrame } = render(
      wrap(
        <Box width={40}>
          <SongList groups={groups} focused={false} onSelect={() => {}} />
        </Box>,
        makeStore(),
      ),
    );
    const lines = (lastFrame() ?? "").split("\n").filter((l) => l.trim() !== "");
    // Exactly two rows: the long title is truncated (not wrapped into a 3rd
    // line) and never shares a line with the second song.
    expect(lines.length).toBe(2);
    expect(lines.some((l) => l.includes("Sample Title"))).toBe(true);
    expect(lines.some((l) => l.includes("Sample Title") && l.includes("xxplaceholderxx"))).toBe(false);
  });

  it("shows a spinner instead of the word while there is no estimate", () => {
    // Only pending rows: the queue is active but has no rate to extrapolate
    // from yet, which is exactly when it used to print "estimating…".
    const items: QueueItem[] = [
      {
        id: "q1",
        source: "youtube",
        sourceLabel: "YouTube",
        track: { id: "t1", title: "Song one", downloadUrl: "x" },
        status: "pending",
        percent: 0,
      },
    ];
    const { lastFrame } = render(
      wrap(<Download />, makeStore({ queue: asQueue(new FakeQueue(items)) })),
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("estimating");
    expect(frame).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  });

  it("download queue stays within the body on a squashed terminal", () => {
    // Overflowing the fixed-height body corrupts Ink's redraw (rows merge),
    // so the queue must fit its row budget even when crowded and short.
    const items: QueueItem[] = Array.from({ length: 20 }, (_, i) => ({
      id: `q${i}`,
      source: "youtube",
      sourceLabel: "YouTube",
      track: { id: String(i), title: `Song number ${i}`, downloadUrl: "x" },
      status: "pending",
      percent: 0,
    }));
    const store = makeStore({
      region: "content",
      // listRows 5 = a body 7 rows tall (a ~15-row terminal).
      listRows: 5,
      queue: asQueue(new FakeQueue(items)),
    });
    const { lastFrame } = render(wrap(<Download />, store));
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(7);
  });

  it("playlist picker stays within its row budget when squashed", () => {
    // The picker may use at most listRows - reserveRows lines; anything more
    // overflows the fixed-height body and corrupts Ink's redraw (the action
    // row and a set row end up mangled into one line).
    const pick = (listRows: number, listCount: number) => {
      const lists = Array.from({ length: listCount }, (_, i) => ({
        id: `l${i}`,
        title: `set number ${i}`,
        url: "x",
      }));
      const { lastFrame } = render(
        wrap(
          <PlaylistPicker
            lists={lists}
            sourceId="youtube"
            onSubmit={() => {}}
            filtering={false}
            setFiltering={() => {}}
          />,
          makeStore({ region: "content", listRows }),
        ),
      );
      return (lastFrame() ?? "").split("\n");
    };

    // A short panel (the VS Code terminal squash): everything still fits,
    // and the action row and the set keep their own separate lines.
    const squashed = pick(7, 1);
    expect(squashed.length).toBeLessThanOrEqual(7);
    const actionLine = squashed.findIndex((l) => l.includes("Download all"));
    const setLine = squashed.findIndex((l) => l.includes("set number 0"));
    expect(actionLine).toBeGreaterThanOrEqual(0);
    expect(setLine).toBeGreaterThanOrEqual(0);
    expect(actionLine).not.toBe(setLine);

    // Crowded and squashed: the scroll window absorbs the excess.
    expect(pick(7, 12).length).toBeLessThanOrEqual(7);
    // Tiny: the status line sheds before any row can overflow.
    expect(pick(4, 12).length).toBeLessThanOrEqual(4);
  });

  it("SongList asks the section to delete the highlighted song on d", async () => {
    const got: string[] = [];
    const { stdin } = render(
      wrap(
        <SongList
          groups={[{ items: [{ value: "t1", title: "Song" }] }]}
          focused
          onSelect={() => {}}
          onDelete={(v) => got.push(v)}
        />,
        makeStore(),
      ),
    );
    await tick();
    stdin.write("d");
    await tick();
    expect(got).toEqual(["t1"]);
  });

  it("SongList deletes the cursor row, not the playing song", async () => {
    const got: string[] = [];
    const { stdin } = render(
      wrap(
        <SongList
          groups={[
            {
              items: [
                { value: "t1", title: "Song one" },
                { value: "t2", title: "Song two" },
              ],
            },
          ]}
          playingId="t1"
          focused
          onSelect={() => {}}
          onDelete={(v) => got.push(v)}
        />,
        makeStore(),
      ),
    );
    await tick();
    stdin.write(DOWN); // cursor moves off the playing song
    await tick();
    stdin.write("d");
    await tick();
    expect(got).toEqual(["t2"]);
  });

  it("library shows a y/esc confirm before deleting, esc keeps the song", async () => {
    const store = makeStore({ library: makeFakeLibrary() });
    const { stdin, lastFrame } = render(wrap(<LibrarySection />, store));
    await tick();
    stdin.write(DOWN); // step off the shuffle action row
    await tick();
    stdin.write("d");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Delete '");
    expect(frame).toContain("esc Keep");
    stdin.write(ESC); // esc keeps the song
    await escTick();
    expect(lastFrame() ?? "").not.toContain("esc Keep");
  });




  it("SongList never renders more rows than the available height", () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      value: String(i),
      title: `Song number ${i}`,
      artist: "Artist",
    }));
    const { lastFrame } = render(
      wrap(
        <SongList
          groups={[{ items }]}
          focused={false}
          reserveRows={2}
          onSelect={() => {}}
        />,
        // listRows 5 − reserveRows 2 = 3 visible rows, so a 50-song list must
        // not overflow the body (which corrupts Ink's redraw).
        makeStore({ listRows: 5 }),
      ),
    );
    const lines = (lastFrame() ?? "").split("\n").filter((l) => l.trim() !== "");
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it("SongList scrolls a grouped list per row, like a flat one (header scrolls off)", async () => {
    // A titled group must window exactly like a flat list: the section header
    // is not pinned, so once the cursor moves past it the header scrolls off
    // the top one row at a time (no freeze-then-jump). height = listRows 4.
    const groups = [
      {
        title: "Src",
        items: Array.from({ length: 10 }, (_, i) => ({
          value: `r${i}`,
          title: `Row${String(i).padStart(2, "0")}`,
        })),
      },
    ];
    const { stdin, lastFrame } = render(
      wrap(
        <SongList groups={groups} focused reserveRows={0} onSelect={() => {}} />,
        makeStore({ listRows: 4 }),
      ),
    );
    await tick();
    // Two rows down (cursor on Row02): the window has advanced one row per
    // step, so the header has scrolled off and the next row is now in view.
    for (let i = 0; i < 2; i++) {
      stdin.write(DOWN);
      await tick();
    }
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("Src"); // header no longer pinned on screen
    expect(frame).toContain("Row03"); // window tracked the cursor smoothly
  });

  it("numbers item rows when `numbered` is set", () => {
    const groups = [
      {
        items: [
          { value: "a", title: "First Track" },
          { value: "b", title: "Second Track" },
        ],
      },
    ];
    const { lastFrame } = render(
      wrap(
        <SongList groups={groups} numbered focused onSelect={() => {}} />,
        makeStore({ listRows: 10 }),
      ),
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/1\s+First Track/);
    expect(frame).toMatch(/2\s+Second Track/);
  });

  it("SongList jumps to the last and first row on End/Home", async () => {
    const groups = [
      {
        items: [
          { value: "a", title: "Alpha Track" },
          { value: "b", title: "Beta Track" },
          { value: "c", title: "Gamma Track" },
          { value: "d", title: "Delta Track" },
          { value: "e", title: "Omega Track" },
        ],
      },
    ];
    const { stdin, lastFrame } = render(
      wrap(
        <SongList groups={groups} focused onSelect={() => {}} />,
        makeStore({ listRows: 3 }),
      ),
    );
    await tick();
    stdin.write(END);
    await tick();
    expect(lastFrame() ?? "").toContain("Omega Track");
    expect(lastFrame() ?? "").not.toContain("Alpha Track");
    stdin.write(HOME);
    await tick();
    expect(lastFrame() ?? "").toContain("Alpha Track");
    expect(lastFrame() ?? "").not.toContain("Omega Track");
  });

  it("TextField moves the cursor to the ends on Home/End", async () => {
    const got: string[] = [];
    const { stdin } = render(<TextField onChange={(v) => got.push(v)} />);
    await tick();
    stdin.write("abc");
    await tick();
    stdin.write(HOME);
    await tick();
    stdin.write("x"); // lands at the start only if Home moved the cursor
    await tick();
    stdin.write(END);
    await tick();
    stdin.write("z"); // and back at the end after End
    await tick();
    expect(got.at(-1)).toBe("xabcz");
  });

  it("TextField collapses a multi-line bracketed paste to one line", async () => {
    const got: string[] = [];
    const { stdin } = render(<TextField onChange={(v) => got.push(v)} />);
    await tick();
    // A terminal paste arrives as one chunk: markers around raw newlines.
    stdin.write(`${ESC}[200~alpha\r\nbeta\ngamma${ESC}[201~`);
    await tick();
    expect(got.at(-1)).toBe("alphabetagamma");
  });

  it("TextField jumps words on Ctrl+arrows", async () => {
    const got: string[] = [];
    const { stdin } = render(<TextField onChange={(v) => got.push(v)} />);
    await tick();
    stdin.write("one two");
    await tick();
    stdin.write(`${ESC}[1;5D`); // Ctrl+Left
    await tick();
    stdin.write("x"); // lands before "two" only if the word jump happened
    await tick();
    expect(got.at(-1)).toBe("one xtwo");
  });

  it("TextField forward-deletes on Delete", async () => {
    const got: string[] = [];
    const { stdin } = render(<TextField onChange={(v) => got.push(v)} />);
    await tick();
    stdin.write("abc");
    await tick();
    stdin.write(HOME);
    await tick();
    stdin.write(`${ESC}[3~`); // Delete key
    await tick();
    expect(got.at(-1)).toBe("bc");
  });
});

/** Walk the settings menu to a row by its label, so added rows never break it. */
async function openMenuRow(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  label: string,
) {
  await tick();
  for (
    let i = 0;
    i < 20 && !(lastFrame() ?? "").includes(`${ICON.pointer} ${label}`);
    i++
  ) {
    stdin.write(DOWN);
    await tick();
  }
  stdin.write("\r");
  await tick();
}

describe("settings format", () => {
  /** Placeholder tracks are all .mp3, so m4a and opus both have work to do. */
  const withSongs = (saved: string[] = []) =>
    makeStore({
      library: makeFakeLibrary(),
      setConfig: (c) => saved.push(c.audioFormat ?? ""),
    });

  it("opens on the current format and marks it", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs()));
    await openMenuRow(stdin, lastFrame, "Format");
    const frame = lastFrame() ?? "";
    expect(frame).toContain(`${ICON.pointer} m4a`);
    expect(frame).toMatch(/m4a .*current/);
  });

  it("saves straight away when no song would change", async () => {
    const saved: string[] = [];
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs(saved)));
    await openMenuRow(stdin, lastFrame, "Format");
    stdin.write(DOWN); // m4a -> mp3, and every placeholder track is mp3
    await tick();
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    expect(saved).toEqual(["mp3"]);
    expect(frame).toContain("Saved. New downloads will be mp3.");
    expect(frame).not.toContain("Switch to");
  });

  it("asks whether to convert the songs when switching formats", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs()));
    await openMenuRow(stdin, lastFrame, "Format");
    stdin.write(DOWN);
    await tick();
    stdin.write(DOWN); // opus
    await tick();
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Switch to opus?");
    expect(frame).toContain("New downloads only");
    expect(frame).toContain("Convert 8 songs too");
  });

  it("switches new downloads only, leaving the songs alone", async () => {
    const saved: string[] = [];
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs(saved)));
    await openMenuRow(stdin, lastFrame, "Format");
    stdin.write(DOWN);
    await tick();
    stdin.write(DOWN); // opus
    await tick();
    stdin.write("\r");
    await tick();
    stdin.write(DOWN); // off Cancel, onto New downloads only
    await tick();
    stdin.write("\r");
    // Select reports the pick from an effect, a render after the keypress, and
    // the menu repaints a render after that. Wait for the note itself: a fixed
    // count of ticks lost that race on Node 24.
    const note = "Saved. New downloads will be opus.";
    for (let i = 0; i < 50 && !(lastFrame() ?? "").includes(note); i++) {
      await tick();
    }
    expect(saved).toEqual(["opus"]);
    expect(lastFrame() ?? "").toContain(note);
  });

  it("offers only the conversion when the format is already set", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs()));
    await openMenuRow(stdin, lastFrame, "Format");
    stdin.write("\r"); // m4a, the setting, with every song still mp3
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Convert to m4a?");
    expect(frame).toContain("Convert 8 songs");
    expect(frame).not.toContain("New downloads only");
  });

  it("won't convert while songs added by hand are being converted", async () => {
    // A convert of added songs, held at its start.
    let release!: () => void;
    const held = new Promise<void>((_, reject) => {
      release = () => reject(new Error("released"));
    });
    const added: Track = {
      id: "local:Drop/z.ogg",
      source: "local",
      sourceTrackId: "Drop/z.ogg",
      title: "Static",
      filePath: path.join(os.tmpdir(), "Drop", "z.ogg"),
      addedAt: new Date(2026, 0, 1).toISOString(),
      lossless: false,
    };
    const running = autoConvertAdded({
      library: makeFakeLibrary([added]),
      config: { ...defaultConfig, convertRules: ["ogg=mp3"] },
      ensureTools: () => held,
    }).catch(() => null);
    try {
      const { stdin, lastFrame } = render(wrap(<Settings />, withSongs()));
      await openMenuRow(stdin, lastFrame, "Format");
      stdin.write("\r"); // m4a, the setting, with every song still mp3
      await tick();
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Wait until the songs you added are converted.");
      expect(frame).not.toContain("Convert 8 songs");
    } finally {
      release();
      await running;
    }
  });

  it("says a handle was saved", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, withSongs()));
    await openMenuRow(stdin, lastFrame, "YouTube handle");
    stdin.write("someone");
    await tick();
    stdin.write("\r");
    await tick();
    expect(lastFrame() ?? "").toContain("Saved.");
  });
});

describe("settings move music folder", () => {
  const CTRL_U = "\u0015";

  const openFolderPage = (
    stdin: { write: (s: string) => void },
    lastFrame: () => string | undefined,
  ) => openMenuRow(stdin, lastFrame, "Move music folder");

  it("shows the entry on the menu", () => {
    const { lastFrame } = render(wrap(<Settings />, makeStore()));
    expect(lastFrame() ?? "").toContain("Move music folder");
  });

  it("opens prefilled with the current folder", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, makeStore()));
    await openFolderPage(stdin, lastFrame);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Move music folder");
    // defaultConfig.libraryDir collapses to a home-relative path.
    expect(frame).toContain("~");
    expect(frame).toContain("soundcli");
  });

  it("rejects a folder nested inside the current one (quoted paste ok)", async () => {
    const { stdin, lastFrame } = render(wrap(<Settings />, makeStore()));
    await openFolderPage(stdin, lastFrame);
    stdin.write(CTRL_U); // clear the prefill
    await tick();
    // Quoted like Windows Explorer's "Copy as path"; the quotes must strip.
    stdin.write('"~/Music/soundcli/inner"');
    await tick();
    stdin.write("\r");
    await tick();
    expect(lastFrame() ?? "").toContain("can't be inside");
  });

  it("blocks the move while downloads are running", async () => {
    const busyQueue = asQueue(
      new FakeQueue([
        {
          id: "q1",
          source: "youtube",
          sourceLabel: "YouTube",
          track: { id: "t-q1", title: "Sample Song", downloadUrl: "x" },
          status: "downloading",
          percent: 10,
        },
      ]),
    );
    const target = path.join(
      os.tmpdir(),
      `sndcli-ui-move-${process.pid}-${Date.now()}`,
    );
    const { stdin, lastFrame } = render(
      wrap(<Settings />, makeStore({ queue: busyQueue })),
    );
    try {
      await openFolderPage(stdin, lastFrame);
      stdin.write(CTRL_U);
      await tick();
      stdin.write(target);
      await tick();
      stdin.write("\r");
      // The confirm page arrives after the async writability mkdir.
      for (
        let i = 0;
        i < 40 && !(lastFrame() ?? "").includes("Move your music?");
        i++
      ) {
        await tick();
      }
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Move your music?");
      expect(frame).toContain("Downloads are running");
      expect(frame).not.toContain("Move everything");
    } finally {
      await fs.rm(target, { recursive: true, force: true });
    }
  });

  it("moves the files and retargets the library end to end", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "sndcli-ui-e2e-"));
    const oldRoot = path.join(base, "old");
    const newRoot = path.join(base, "new");
    const oldFile = path.join(oldRoot, "SetA", "Song One.mp3");
    await fs.mkdir(path.dirname(oldFile), { recursive: true });
    await fs.writeFile(oldFile, "dummy-audio");
    const track: Track = {
      id: "local:900000001",
      source: "local",
      sourceTrackId: "900000001",
      title: "Song One",
      filePath: oldFile,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const upserts: Track[][] = [];
    const fakeLib = {
      all: () => [track],
      upsertMany: async (ts: Track[]) => {
        upserts.push(ts);
      },
      flushSync: () => {},
    } as unknown as Library;
    let savedDir: string | null = null;
    const store = makeStore({
      config: { ...defaultConfig, libraryDir: oldRoot },
      library: fakeLib,
      queue: asQueue(new FakeQueue()),
      setConfig: (c) => {
        savedDir = c.libraryDir;
      },
    });
    const { stdin, lastFrame } = render(wrap(<Settings />, store));
    try {
      await openFolderPage(stdin, lastFrame);
      stdin.write(CTRL_U);
      await tick();
      stdin.write(newRoot);
      await tick();
      stdin.write("\r");
      for (
        let i = 0;
        i < 40 && !(lastFrame() ?? "").includes("Move everything");
        i++
      ) {
        await tick();
      }
      // The Select registers its input listener in a passive effect one task
      // after its first frame; give it that task before driving it.
      await tick();
      stdin.write(DOWN); // ‹ Cancel → Move everything
      await tick();
      stdin.write("\r");
      // The move runs async; wait for the menu (Wipe all only lives there).
      for (
        let i = 0;
        i < 40 && !(lastFrame() ?? "").includes("Wipe all");
        i++
      ) {
        await tick();
      }
      expect(lastFrame() ?? "").toContain("Wipe all");
      // The file physically moved and the old root emptied away.
      await expect(
        fs.readFile(path.join(newRoot, "SetA", "Song One.mp3"), "utf8"),
      ).resolves.toBe("dummy-audio");
      await expect(fs.access(oldFile)).rejects.toThrow();
      // Config repointed and the index retargeted to the new path.
      expect(savedDir).toBe(path.resolve(newRoot));
      expect(upserts).toHaveLength(1);
      expect(upserts[0]![0]!.filePath).toBe(
        path.join(path.resolve(newRoot), "SetA", "Song One.mp3"),
      );
      // A clean move leaves no partial-failure note behind.
      expect(lastFrame() ?? "").not.toContain("stayed in the old folder");
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
    // Three screens driven a tick at a time, behind every render before it in
    // this file: about 1.5 s by itself and close to the default 5 s here.
  }, 20_000);
});

describe("queue copy, banner, overlay, welcome paste", () => {
  const errorItem = (
    id: string,
    title: string,
    error = "yt-dlp failed (exit 1): ERROR: [soundcloud] Unable to download JSON metadata: HTTP Error 404: Not Found",
  ): QueueItem => ({
    id,
    source: "soundcloud",
    sourceLabel: "SoundCloud",
    track: { id: `t-${id}`, title, downloadUrl: "x" },
    status: "error",
    percent: 0,
    error,
  });
  const drm = "ERROR: [soundcloud] 900000008: This video is DRM protected";
  // Unmounted at once: an app left mounted keeps a timer running, and enough
  // of them starve the timing-sensitive paste test further down this file.
  const frameOf = (store: ReturnType<typeof makeStore>): string => {
    const { lastFrame, unmount } = render(wrap(<Download />, store));
    const frame = lastFrame() ?? "";
    unmount();
    return frame;
  };

  it("failed rows sink below the queue and the header says failed", () => {
    const items: QueueItem[] = [
      // A timeout, so a retry could still fix it and f Retry has a job.
      errorItem(
        "e1",
        "Dead Track",
        "yt-dlp failed (exit 1): ERROR: unable to download video data: The read operation timed out",
      ),
      {
        id: "p1",
        source: "soundcloud",
        sourceLabel: "SoundCloud",
        track: { id: "t-p1", title: "Queued Track", downloadUrl: "y" },
        status: "pending",
        percent: 0,
      },
    ];
    const store = makeStore({ queue: asQueue(new FakeQueue(items)) });
    const { lastFrame } = render(wrap(<Download />, store));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("1 failed");
    expect(frame).not.toContain("to retry");
    expect(frame).toContain("Retry"); // f Retry stays the call to action
    const lines = frame.split("\n");
    const queued = lines.findIndex((l) => l.includes("Queued Track"));
    const failed = lines.findIndex((l) => l.includes("Dead Track"));
    expect(queued).toBeGreaterThanOrEqual(0);
    expect(failed).toBeGreaterThan(queued);
  });

  it("a permanent-failure burst shows the stale-downloader banner", () => {
    const store = makeStore({
      queue: asQueue(new FakeQueue([errorItem("e1", "Dead Track")], false, "SoundCloud")),
    });
    const { lastFrame } = render(wrap(<Download />, store));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("SoundCloud keeps failing");
    expect(frame).toContain("restart soundcli to update the downloader");
  });

  it("the summary states the outcome and drops empty counts", () => {
    // The batch that prompted this: nothing saved, a few failures, the rest
    // canceled. The old line printed "0 already saved", printed an input total
    // nothing on screen explained, and never said how many actually landed.
    const canceledItem = (id: string): QueueItem => ({
      id,
      source: "soundcloud",
      sourceLabel: "SoundCloud",
      track: { id: `t-${id}`, title: `Track ${id}`, downloadUrl: "x" },
      status: "canceled",
      percent: 0,
    });
    const items: QueueItem[] = [
      ...Array.from({ length: 7 }, (_, i) => errorItem(`e${i}`, `Track ${i}`)),
      ...Array.from({ length: 100 }, (_, i) => canceledItem(`c${i}`)),
    ];
    const store = makeStore({ queue: asQueue(new FakeQueue(items)) });
    const { lastFrame } = render(wrap(<Download />, store));
    const frame = lastFrame() ?? "";
    // Dead tracks are out of reach, so they sit outside "of N" and are not
    // called failed.
    expect(frame).toContain("0 of 100 saved");
    expect(frame).toContain("7 unavailable");
    expect(frame).toContain("100 canceled");
    // No zero-valued chunk, and no "some failed" on a batch where all of them did.
    expect(frame).not.toContain("already saved");
    expect(frame).not.toContain("some failed");
    // A canceled batch says it stopped rather than "Done".
    expect(frame).toContain("Stopped");
    // Every failure here is a dead track, so plain retry has no job; only the
    // deliberate one is offered.
    expect(frame).not.toContain("f Retry");
    expect(frame).toContain("F Retry all");
  });

  it("shows the halt only while it still has rows parked", () => {
    const row = (id: string, status: QueueItem["status"]): QueueItem => ({
      id,
      source: "soundcloud",
      sourceLabel: "SoundCloud",
      track: { id: `t-${id}`, title: "Track One", downloadUrl: "x" },
      status,
      percent: 0,
    });
    const parked = render(
      wrap(
        <Download />,
        makeStore({ queue: asQueue(new FakeQueue([row("p1", "paused")], true)) }),
      ),
    );
    expect(parked.lastFrame() ?? "").toContain("] resumes");

    // With nothing parked (a cancel, or a streak that tripped on the last
    // track) nothing is on hold, so the banner must go with its hint.
    const canceled = render(
      wrap(
        <Download />,
        makeStore({ queue: asQueue(new FakeQueue([row("c1", "canceled")], true)) }),
      ),
    );
    const frame = canceled.lastFrame() ?? "";
    expect(frame).not.toContain("Rate-limited");
    expect(frame).not.toContain("] resumes");
  });

  it("states a run of one reason once and keeps plain retry off dead tracks", () => {
    const items: QueueItem[] = [
      errorItem("d1", "Track A", drm),
      errorItem("d2", "Track B", drm),
      errorItem("d3", "Track C", drm),
    ];
    const frame = frameOf(makeStore({ queue: asQueue(new FakeQueue(items)) }));
    expect(frame.split("DRM protected").length - 1).toBe(1);
    expect(frame).toContain("Track C");
    expect(frame).not.toContain("f Retry");
  });

  it("counts a track left alone from memory without listing it again", () => {
    const items: QueueItem[] = [
      { ...errorItem("d1", "Old News", drm), remembered: true },
      errorItem("d2", "Fresh Miss", drm),
    ];
    const frame = frameOf(makeStore({ queue: asQueue(new FakeQueue(items)) }));
    expect(frame).toContain("All done");
    expect(frame).toContain("2 unavailable");
    expect(frame).toContain("Fresh Miss");
    expect(frame).not.toContain("Old News");
    expect(frame).toContain("F Retry all");
  });

  it("keeps a row's detail beside its title on a wide pane", () => {
    // Rendered 100 columns wide: uncapped, the reason would sit at column 100.
    const items: QueueItem[] = [
      errorItem("w1", "Long Title ".repeat(12).trim(), drm),
    ];
    const frame = frameOf(makeStore({ queue: asQueue(new FakeQueue(items)) }));
    const row = frame.split("\n").find((l) => l.includes("Long Title"));
    expect(row).toBeDefined();
    expect(row!.length).toBeLessThanOrEqual(72);
    expect(row!.endsWith("DRM protected")).toBe(true);
  });

  it("says a row is retrying instead of showing a stale percent", () => {
    const items: QueueItem[] = [
      {
        id: "r1",
        source: "youtube",
        sourceLabel: "YouTube",
        track: { id: "t-r1", title: "Track One", downloadUrl: "x" },
        status: "downloading",
        percent: 37,
        retrying: true,
      },
    ];
    const frame = frameOf(makeStore({ queue: asQueue(new FakeQueue(items)) }));
    expect(frame).toContain("retrying…");
    expect(frame).not.toContain("37%");
  });

  it("hands the screen back to the picker once a batch settles", () => {
    // A finished batch used to hold the whole pane until ↵ Done dismissed it.
    // Now it is a receipt above the picker, with nothing to dismiss.
    const settled = frameOf(
      makeStore({ queue: asQueue(new FakeQueue([errorItem("d1", "Track A", drm)])) }),
    );
    expect(settled).toContain("1 unavailable");
    expect(settled).toContain("Track A");
    expect(settled).toContain("Your public playlists");
    expect(settled).not.toContain("↵ Done");

    // A live batch still owns the pane.
    const pending: QueueItem = {
      id: "p1",
      source: "soundcloud",
      sourceLabel: "SoundCloud",
      track: { id: "t-p1", title: "Track B", downloadUrl: "x" },
      status: "pending",
      percent: 0,
    };
    const live = frameOf(makeStore({ queue: asQueue(new FakeQueue([pending])) }));
    expect(live).toContain("Downloading");
    expect(live).not.toContain("Your public playlists");
  });

  it("fits the receipt around the picker and counts what it can't list", () => {
    const items: QueueItem[] = Array.from({ length: 20 }, (_, i) =>
      errorItem(`e${i}`, `Track ${i}`, drm),
    );
    // listRows 14 is a body 16 rows tall: seven failures, then the count.
    const roomy = frameOf(
      makeStore({ listRows: 14, queue: asQueue(new FakeQueue(items)) }),
    ).split("\n");
    expect(roomy.length).toBeLessThanOrEqual(16);
    expect(roomy.some((l) => l.includes("+13 more"))).toBe(true);
    // Squashed (a body 7 rows tall): the rows go and the picker still fits.
    const squashed = frameOf(
      makeStore({ listRows: 5, queue: asQueue(new FakeQueue(items)) }),
    ).split("\n");
    expect(squashed.length).toBeLessThanOrEqual(7);
    expect(squashed.some((l) => l.includes("Spotify"))).toBe(true);
  });

  it("help overlay keeps every key and label on a single line", () => {
    const { lastFrame } = render(
      wrap(<HelpOverlay />, makeStore({ cols: 100 })),
    );
    const lines = (lastFrame() ?? "").split("\n");
    // The longest chord and labels sit intact on one row each; a wrapped
    // cell would split these strings across lines.
    expect(
      lines.some((l) => l.includes("PgUp PgDn") && l.includes("Jump a page")),
    ).toBe(true);
    expect(lines.some((l) => l.includes("Pause / resume all"))).toBe(true);
    expect(lines.some((l) => l.includes("Pick: toggle row"))).toBe(true);
  });

  it("help overlay keeps a complete bordered box when compact", () => {
    const { lastFrame } = render(
      wrap(<HelpOverlay />, makeStore({ cols: 100, compact: true })),
    );
    const lines = (lastFrame() ?? "").split("\n").filter((l) => l.trim() !== "");
    // The card must stay a closed box: a top corner on the first row and a
    // bottom corner on the last. If the compact card overflowed, the bottom
    // border (and footer) would be the part that clips off.
    expect(lines[0]).toContain("╭"); // ╭
    expect(lines[lines.length - 1]).toContain("╰"); // ╰
    // Still the same card: header, a sample chord, and the close hint (folded
    // into the header row in compact, not a separate footer line).
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Keyboard");
    expect(frame).toContain("PgUp PgDn");
    expect(frame).toContain("? esc to close");
  });

  it("help overlay keeps its standalone footer line when not compact", () => {
    const { lastFrame } = render(
      wrap(<HelpOverlay />, makeStore({ cols: 100, compact: false })),
    );
    expect(lastFrame() ?? "").toContain("Press ? or esc to close");
  });

  it("playlists / opens local filter instead of jumping to library", async () => {
    const sections: string[] = [];
    const store = makeStore({
      region: "content",
      section: "playlists",
      library: makeFakeLibrary(),
      setSection: (s) => sections.push(s),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    await tick();
    stdin.write("/");
    await tick();
    expect(sections).not.toContain("library");
    expect(lastFrame() ?? "").toContain("Search playlists");
  });

  it("playlists shows source filter tabs like library", () => {
    const { lastFrame } = render(
      wrap(
        <Playlists />,
        makeStore({ region: "content", library: makeFakeLibrary() }),
      ),
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("All");
    expect(frame).toContain("YouTube");
    expect(frame).toContain("SoundCloud");
    const lines = frame.split("\n");
    const allLine = lines.findIndex((l) => l.includes("All") && l.includes("YouTube"));
    const filterLine = lines.findIndex((l) => l.includes("Press / to search…"));
    expect(allLine).toBeGreaterThanOrEqual(0);
    expect(filterLine).toBeGreaterThan(allLine);
  });

  it("playlists shows the folders above a playlist as groups, in name order", async () => {
    const root = path.join(os.tmpdir(), "lib-nested");
    const added = (id: string, ...segs: string[]): Track => ({
      id: `local:${id}`,
      source: "local",
      sourceTrackId: id,
      title: `Song ${id}`,
      playlist: segs.at(-2),
      filePath: path.join(root, ...segs),
      // Newest first is the reverse of the name order below.
      addedAt: new Date(2026, 0, id.charCodeAt(0)).toISOString(),
    });
    const library = makeFakeLibrary([
      added("a", "Zebra Tapes", "Albums", "2021 Glass Hours", "a.m4a"),
      added("b", "Zebra Tapes", "Albums", "2023 Night Drive", "b.m4a"),
      added("c", "Zebra Tapes", "Singles", "Salt Lines", "c.m4a"),
      {
        ...added("d", "YouTube", "lumen", "Chill", "d.m4a"),
        id: "youtube:d",
        source: "youtube",
        owner: "lumen",
      },
    ]);
    const { lastFrame, stdin } = render(
      wrap(
        <Playlists />,
        makeStore({
          region: "content",
          library,
          config: {
            ...defaultConfig,
            libraryDir: root,
            tabRules: ["Zebra Tapes=folder:Zebra Tapes"],
          },
        }),
      ),
    );
    const rows = () =>
      (lastFrame() ?? "")
        .split("\n")
        .map((l) => l.replace(/[❯▌]/g, "").trim())
        .filter((l) => /Chill|Glass|Night|Salt|·\s+\d+$/.test(l))
        .map((l) => l.replace(/\s+\d+ songs?$/, "").replace(/\s+/g, " "));

    // Under All: the tab, then the folders inside it. A download's platform
    // and account folders are not shown.
    expect(rows()).toEqual([
      "YouTube · 1",
      "Chill",
      "Zebra Tapes / Albums · 2",
      "2021 Glass Hours",
      "2023 Night Drive",
      "Zebra Tapes / Singles · 1",
      "Salt Lines",
    ]);

    // Inside the tab its own name is left out of the groups.
    stdin.write("]");
    await tick();
    stdin.write("]");
    await tick();
    expect(rows()).toEqual([
      "Albums · 2",
      "2021 Glass Hours",
      "2023 Night Drive",
      "Singles · 1",
      "Salt Lines",
    ]);
  });

  it("playlists with no tabs groups by folder alone, in name order", async () => {
    const root = path.join(os.tmpdir(), "lib-plain");
    const added = (id: string, ...segs: string[]): Track => ({
      id: `local:${id}`,
      source: "local",
      sourceTrackId: id,
      title: `Song ${id}`,
      playlist: segs.at(-2),
      filePath: path.join(root, ...segs),
      addedAt: new Date(2026, 0, 1).toISOString(),
    });
    const rowsOf = (tracks: Track[]) =>
      (
        render(
          wrap(
            <Playlists />,
            makeStore({
              region: "content",
              library: makeFakeLibrary(tracks),
              config: { ...defaultConfig, libraryDir: root },
            }),
          ),
        ).lastFrame() ?? ""
      )
        .split("\n")
        .map((l) => l.replace(/[❯▌]/g, "").trim())
        .filter((l) => /Glass|Night|Salt|·\s+\d+$/.test(l))
        .map((l) => l.replace(/\s+\d+ songs?$/, "").replace(/\s+/g, " "));

    // Listed newest first, the reverse of the name order.
    const flat = [added("a", "Salt Lines", "a.mp3"), added("b", "Glass Hours", "b.mp3")];
    expect(rowsOf(flat)).toEqual(["Glass Hours", "Salt Lines"]);
    // Nothing is set apart as "Other" when nothing has a tab.
    expect(
      rowsOf([...flat, added("c", "Zebra Tapes", "Albums", "Night Drive", "c.mp3")]),
    ).toEqual(["Glass Hours", "Salt Lines", "Zebra Tapes / Albums · 1", "Night Drive"]);
  });

  it("playlists search finds a playlist by the folders it sits in", async () => {
    const root = path.join(os.tmpdir(), "lib-search");
    const library = makeFakeLibrary(
      [
        ["Zebra Tapes", "Albums", "Night Drive"],
        ["Zebra Tapes", "Singles", "Salt Lines"],
        ["Ember", "Glass Hours"],
      ].map((segs, i) => ({
        id: `local:${i}`,
        source: "local" as const,
        sourceTrackId: String(i),
        title: `Song ${i}`,
        playlist: segs.at(-1),
        filePath: path.join(root, ...segs, `${i}.mp3`),
        addedAt: new Date(2026, 0, 1 + i).toISOString(),
      })),
    );
    const { stdin, lastFrame } = render(
      wrap(
        <Playlists />,
        makeStore({
          region: "content",
          library,
          config: { ...defaultConfig, libraryDir: root },
        }),
      ),
    );
    await tick();
    stdin.write("/");
    await tick();
    stdin.write("zebra");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Night Drive");
    expect(frame).toContain("Salt Lines");
    expect(frame).not.toContain("Glass Hours");
  });

  it("playlists drill-down does not violate hook order", async () => {
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    expect(lastFrame() ?? "").toContain("playlist one");
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Song Title");
    // Expanded drill-down keeps the idle search hint, same as Library.
    expect(frame).toContain("Press / to search…");
    expect(frame).toContain("Shuffle all (2)");
  });

  it("playlists drill-down shuffle names the matches while searching", async () => {
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    await tick();
    stdin.write("\r");
    await tick();
    stdin.write("/");
    await tick();
    stdin.write("song");
    await tick();
    expect(lastFrame() ?? "").toContain("Shuffle matches (2)");
  });

  it("library keeps shuffle during a search and plays only the matches", async () => {
    let played: string[] = [];
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
      playTrack: (_t, list) => {
        played = (list ?? []).map((t) => t.title);
      },
    });
    const { stdin, lastFrame } = render(wrap(<LibrarySection />, store));
    await tick();
    stdin.write("/");
    await tick();
    stdin.write("another artist");
    await tick();
    stdin.write("\r"); // submit the search: the list takes the keys again
    await tick();
    expect(lastFrame() ?? "").toContain("Shuffle matches (3)");
    stdin.write("\r");
    await tick();
    expect(played.sort()).toEqual(
      ["A Longer Song Title", "Closing Song", "Late Night Song"],
    );
  });

  it("playlists drill-down shows runtime and numbered tracks", async () => {
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    await tick();
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    // Coarse runtime sits in the subtitle…
    expect(frame).toMatch(/\d+\s*min/);
    // …and the first track is numbered.
    expect(frame).toMatch(/1\s+Song Title/);
  });

  it("playlists drill-down follows the source feed order, strays last", async () => {
    const mk = (n: number, title: string, playlistPos?: number): Track => ({
      id: `youtube:yourhandle:o${n}`,
      source: "youtube",
      sourceTrackId: `o${n}`,
      title,
      artist: "Artist Name",
      durationSec: 100,
      filePath: `/music/soundcli/youtube/yourhandle/order-${n}.mp3`,
      playlist: "ordered set",
      playlistPos,
      owner: "yourhandle",
      addedAt: new Date(Date.UTC(2026, 0, 30 - n)).toISOString(),
    });
    // Array order = addedAt newest-first, i.e. scrambled completion order.
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary([
        mk(1, "Downloaded Last", 3),
        mk(2, "Downloaded Mid", 1),
        mk(3, "Downloaded First", 2),
        mk(4, "Adopted Stray"), // no feed position: stays at the end
      ]),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    await tick();
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/1\s+Downloaded Mid/);
    expect(frame).toMatch(/2\s+Downloaded First/);
    expect(frame).toMatch(/3\s+Downloaded Last/);
    expect(frame).toMatch(/4\s+Adopted Stray/);
  });

  it("playlists sets view leaves captureMode none so esc reaches the sidebar", async () => {
    const modes: string[] = [];
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
      setCaptureMode: (m) => modes.push(m),
    });
    render(wrap(<Playlists />, store));
    await tick();
    // Browsing sets must not claim "picker": that swallows the global esc and
    // strands focus in the content pane (regression).
    expect(modes).not.toContain("picker");
    expect(modes.at(-1)).toBe("none");
  });

  it("history shows source tabs and a search prompt", () => {
    const history = {
      ids: () => ["youtube:yourhandle:t1", "soundcloud:yourhandle:t6"],
      onChange: () => () => {},
      getVersion: () => 0,
    } as unknown as PlayHistory;
    const { lastFrame } = render(
      wrap(
        <HistorySection />,
        makeStore({ region: "content", library: makeFakeLibrary(), history }),
      ),
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("All");
    expect(frame).toContain("YouTube");
    expect(frame).toContain("SoundCloud");
    expect(frame).toContain("Press / to search…");
    expect(frame).toContain("Song Title");
  });

  it("history / opens local search instead of jumping to library", async () => {
    const sections: string[] = [];
    const history = {
      ids: () => ["youtube:yourhandle:t1"],
      onChange: () => () => {},
      getVersion: () => 0,
    } as unknown as PlayHistory;
    const store = makeStore({
      region: "content",
      section: "history",
      library: makeFakeLibrary(),
      history,
      setSection: (s) => sections.push(s),
    });
    const { stdin, lastFrame } = render(wrap(<HistorySection />, store));
    await tick();
    stdin.write("/");
    await tick();
    expect(sections).not.toContain("library");
    expect(lastFrame() ?? "").not.toContain("Press / to search…");
  });

  it("download consumes a pasted playlist link", async () => {
    let cleared = false;
    const store = makeStore({
      region: "content",
      section: "download",
      pendingAdd: "https://www.youtube.com/playlist?list=PLtest123",
      setPendingAdd: (v) => {
        if (v === null) cleared = true;
      },
    });
    const { lastFrame } = render(wrap(<Download />, store));
    for (let i = 0; i < 8; i++) {
      await tick();
      if ((lastFrame() ?? "").includes("Ready to download")) break;
    }
    expect(cleared).toBe(true);
    expect(lastFrame() ?? "").toContain("Ready to download");
  });

  it("meets a failed listing with a calm line and Try again on top", async () => {
    const spy = vi
      .spyOn(ytdlp, "enumerate")
      .mockRejectedValue(new Error("HTTP Error 404: Not Found (caused by X)"));
    const store = makeStore({
      region: "content",
      section: "download",
      pendingAdd: "https://soundcloud.com/lumen/velvet-signal",
      setPendingAdd: () => {},
    });
    const { lastFrame, unmount } = render(wrap(<Download />, store));
    for (let i = 0; i < 8 && !(lastFrame() ?? "").includes("Try again"); i++) {
      await tick();
    }
    const frame = lastFrame() ?? "";
    unmount();
    spy.mockRestore();
    expect(frame).toContain("Couldn't find that on SoundCloud");
    expect(frame).not.toContain("HTTP Error");
    expect(frame.indexOf("Try again")).toBeLessThan(
      frame.indexOf("Try a different handle"),
    );
  });

  it("welcome pastes straight into the download flow", async () => {
    const got: (string | null)[] = [];
    const sections: string[] = [];
    const store = makeStore({
      setPendingAdd: (v) => got.push(v),
      setSection: (s) => sections.push(s),
    });
    const { stdin, lastFrame } = render(wrap(<Welcome />, store));
    await tick();
    expect(lastFrame() ?? "").toContain("Where's your music?");
    stdin.write("https://soundcloud.com/artist/track");
    await tick();
    expect(got).toEqual(["https://soundcloud.com/artist/track"]);
    expect(sections).toEqual(["download"]);
  });

  it("library: t opens rename on the cursor row, gated off the list", async () => {
    const played: string[] = [];
    const store = makeStore({
      region: "content",
      library: makeFakeLibrary(),
      playTrack: (t) => played.push(t.title),
    });
    const { stdin, lastFrame } = render(wrap(<LibrarySection />, store));
    await tick();
    // Step off the shuffle action row onto the first song, then rename it.
    stdin.write(DOWN);
    await tick();
    stdin.write("t");
    await tick();
    // The rename field (prefilled with the title) replaces the search hint.
    expect(lastFrame() ?? "").not.toContain("Press / to search…");
    // The list is unfocused while the field is open: enter submits the rename
    // (unchanged title = noop) instead of also playing the cursor row.
    stdin.write("\r");
    // The submit path is async even for an unchanged title (renameTrack is
    // awaited before the field closes), so one task is not always enough for
    // the hint to come back on a slow machine; wait for it.
    for (
      let i = 0;
      i < 40 && !(lastFrame() ?? "").includes("Press / to search…");
      i++
    ) {
      await tick();
    }
    expect(played).toEqual([]);
    expect(lastFrame() ?? "").toContain("Press / to search…");
  });

  it("playlists: t opens the set rename prefilled with its name", async () => {
    const store = makeStore({
      region: "content",
      section: "playlists",
      library: makeFakeLibrary(),
    });
    const { stdin, lastFrame } = render(wrap(<Playlists />, store));
    await tick();
    stdin.write("t");
    await tick();
    // The rename field replaces the search hint row, prefilled with the name.
    expect(lastFrame() ?? "").not.toContain("Press / to search…");
    // esc cancels without renaming.
    stdin.write(ESC);
    await escTick();
    expect(lastFrame() ?? "").toContain("Press / to search…");
  });
});

describe("config changed outside the dashboard", () => {
  it("takes in a change made with sndcli config, and only a sound one", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sndcli-ui-config-"));
    const file = path.join(dir, "config.json");
    const now: Config = { ...defaultConfig, libraryDir: dir, firstRunComplete: true };
    await fs.writeFile(file, JSON.stringify(now));
    const writes = { count: 0, last: Promise.resolve() as Promise<unknown> };
    const read = () => loadConfig(file);
    try {
      expect(await changedOnDisk(() => now, writes, read)).toBeNull();
      const rules = ["Zebra=artist:Zebra Tapes"];
      await fs.writeFile(file, JSON.stringify({ ...now, tabRules: rules }));
      expect((await changedOnDisk(() => now, writes, read))?.tabRules).toEqual(rules);
      // Half written, or no config at all: left alone, never applied.
      await fs.writeFile(file, '{"libraryDir": "');
      expect(await changedOnDisk(() => now, writes, read)).toBeNull();
      await fs.writeFile(file, "null");
      expect(await changedOnDisk(() => now, writes, read)).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("never undoes a change the dashboard is still saving", async () => {
    const now: Config = { ...defaultConfig, firstRunComplete: true };
    // The file as the next read would find it.
    let onDisk = now;
    const read = async () => ({ ...onDisk });
    // A handle set here, its write not landed yet.
    const mine = { ...now, youtubeHandle: "lumen" };
    let land!: () => void;
    const writes = {
      count: 1,
      last: new Promise<void>((r) => (land = r)).then(() => {
        onDisk = mine;
      }) as Promise<unknown>,
    };
    const seen = changedOnDisk(() => mine, writes, read);
    await tick();
    land();
    expect(await seen).toBeNull();
    // A write that starts while the file is read: what was read is dropped.
    onDisk = { ...mine, tabOrder: ["Zebra"] };
    const raced = changedOnDisk(() => mine, writes, () => {
      writes.count++;
      return read();
    });
    expect(await raced).toBeNull();
  });
});
