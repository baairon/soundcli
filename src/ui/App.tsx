import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout, useStdin } from "ink";
import { Spinner } from "@inkjs/ui";
import { ensureBinaries, type Binaries } from "../bin/binaries";
import { ensureFfmpeg } from "../bin/ffmpeg-fetch";
import { ensureMpvInstalled } from "../bin/mpv-install";
import { finalizeStagedYtDlp } from "../bin/ytdlp-fetch";
import { maybeUpdateYtDlp } from "../bin/ytdlp-update";
import {
  changedKeys,
  loadConfig,
  patchConfig,
  type Config,
} from "../config/config";
import { promises as fs } from "node:fs";
import { DownloadQueue } from "../download/queue";
import { loadQueue } from "../download/persist";
import { holdForDashboard, type DashboardHold } from "../cli/handoff";
import { TICK_MS } from "../cli/instance";
import { Library as LibraryStore } from "../library/library";
import { migrateOwnerLayout } from "../library/migrate";
import { reconcileLibrary } from "../library/reconcile";
import { autoConvertAdded, converting } from "../library/auto-convert";
import { configFile, legacyArchiveFile } from "../config/paths";
import type { Track } from "../library/types";
import { Playback, type PlaybackState } from "../player/playback";
import { PlayHistory } from "../player/history";
import {
  StoreContext,
  type CaptureMode,
  type PlaylistsDepth,
  type Region,
  type Section,
  type Store,
} from "./store";
import { Sidebar } from "./components/Sidebar";
import { NowPlayingBar } from "./components/NowPlayingBar";
import { Rule } from "./components/Rule";
import { Footer } from "./components/Footer";
import { HelpOverlay } from "./components/HelpOverlay";
import { Logo } from "./components/Logo";
import { LOGO_LINES } from "./logo";
import { footerHints, sectionForDigit } from "./keymap";
import {
  handlePlayerMode,
  handlePlayerTransport,
  playerCanControl,
  shouldBlockPlayerSpace,
} from "./player-keys";
import { COLOR, ICON, RULE } from "./theme";
import { Library as LibrarySection } from "./sections/Library";
import { Playlists } from "./sections/Playlists";
import { History } from "./sections/History";
import { Download } from "./sections/Download";
import { Settings } from "./sections/Settings";
import { Welcome } from "./views/Welcome";
import { useMouseWheel } from "./hooks/useMouseWheel";

interface Boot {
  library: LibraryStore;
  binaries: Binaries;
  queue: DownloadQueue;
  playback: Playback;
  history: PlayHistory;
}

/**
 * The config file when it says something `current()` does not, for taking in
 * a change made with `sndcli config` meanwhile; null when there is nothing to
 * take. `writes` counts this dashboard's own writes and holds the latest: it
 * reads only once they have landed, and gives up when another starts
 * meanwhile, so it never undoes one. A file that can't be read or parsed
 * loads as the first-run defaults, which it turns away.
 */
export async function changedOnDisk(
  current: () => Config | null,
  writes: { count: number; last: Promise<unknown> },
  read: () => Promise<Config> = loadConfig,
): Promise<Config | null> {
  const started = writes.count;
  await writes.last;
  const disk = await read().catch(() => null);
  const now = current();
  if (!disk?.firstRunComplete || !now || writes.count !== started) return null;
  return Object.keys(changedKeys(now, disk)).length > 0 ? disk : null;
}

function Content({ section }: { section: Section }) {
  switch (section) {
    case "library":
      return <LibrarySection />;
    case "playlists":
      return <Playlists />;
    case "history":
      return <History />;
    case "download":
      return <Download />;
    case "settings":
      return <Settings />;
  }
}

export function App({ initialAdd }: { initialAdd?: string } = {}) {
  useMouseWheel();
  const { exit } = useApp();
  const { isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    rows: stdout?.rows ?? 24,
    cols: stdout?.columns ?? 80,
  });
  useEffect(() => {
    if (!stdout) return;
    let last = { rows: stdout.rows ?? 24, cols: stdout.columns ?? 80 };
    const onResize = (): void => {
      const next = { rows: stdout.rows ?? 24, cols: stdout.columns ?? 80 };
      if (next.rows === last.rows && next.cols === last.cols) return;
      // Shrinking strands rows outside the new viewport that Ink can no
      // longer erase (Ink only self-clears when the width drops, and ConPTY
      // reflow leaves similar junk), and they linger as mangled lines.
      // Hard-clear so the repaint that follows starts from a blank screen.
      if (next.rows < last.rows || next.cols < last.cols) {
        stdout.write("\x1b[2J\x1b[H");
      }
      last = next;
      setSize(next);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  const rows = size.rows;
  const cols = size.cols;

  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("Getting your music ready…");
  const [mpvStatus, setMpvStatus] = useState<string | null>(null);
  const [boot, setBoot] = useState<Boot | null>(null);
  const [config, setConfigState] = useState<Config | null>(null);
  // The config as last rendered, for working out what a change touched.
  const lastConfig = useRef<Config | null>(null);
  lastConfig.current = config;
  const writes = useRef({ count: 0, last: Promise.resolve() as Promise<unknown> });
  const writeConfig = (change: (disk: Config) => Config): void => {
    writes.current.count++;
    writes.current.last = patchConfig(change).catch(() => {});
  };
  // Stops an auto-convert in flight when the app quits.
  const convertAbort = useRef(new AbortController());
  // Bumped by `r` on the setup-failed screen to re-run the whole bootstrap.
  const [bootAttempt, setBootAttempt] = useState(0);
  // Guards the bootstrap effect against overlapping runs across retries.
  const booting = useRef(false);
  // This dashboard's hold on the library and queue (see cli/handoff). While
  // another dashboard has the claim this one runs as before and keeps trying.
  const hold = useRef<DashboardHold | null>(null);
  // Clears the transient "couldn't set up the player" line; cleaned on unmount.
  const mpvStatusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (mpvStatusTimer.current) clearTimeout(mpvStatusTimer.current);
    },
    [],
  );

  // Fit the whole layout inside the terminal so content never gets clipped.
  // Below ~20 rows we go "compact": shed the footer hint bar (the `?`
  // cheatsheet still has every key) and the body's top margin, and sections
  // drop their idle search hint, so every freed row goes to the song list. The
  // now-playing divider holds until even shorter terminals force it out.
  const compact = rows < 20;
  // The block wordmark stays in every height, compact included, so the app
  // never reads as bare chrome; it's width-gated only. Below 34 cols there is
  // no logo (no text fallback), reserving a row only for the transient mpv
  // line, and the thin top rule alone marks the header.
  const showLogo = cols >= 34;
  const showTopRule = compact || showLogo;
  const showDivider = rows >= 12;
  const showFooter = !compact;
  const brandHeight = showLogo ? LOGO_LINES.length : mpvStatus ? 1 : 0;
  const chrome =
    brandHeight +
    (showTopRule ? 1 : 0) +
    (compact ? 0 : 1) + // body's marginTop
    (showDivider ? 1 : 0) +
    1 + // now-playing bar
    (showFooter ? 1 : 0);
  const bodyH = Math.max(6, rows - 1 - chrome);
  // Let the list fill the body: it's a fixed-height box and SongList already
  // windows its rows, so the only bound we need is the body height itself
  // (minus the standard header + a slack row). No fixed cap, which used to
  // strand dead space below the list on tall terminals.
  const listRows = Math.max(3, bodyH - 2);
  // Root padding (2) + sidebar (20) + its margin (1) + the content rail (1)
  // + its padding (2), with 2 columns of slack.
  const contentWidth = Math.max(20, cols - 28);

  const [section, setSection] = useState<Section>("library");
  // Launch with the sidebar menu focused so the first thing you meet is the
  // app's map; the song list is one tab/enter away.
  const [region, setRegion] = useState<Region>("sidebar");
  const [captureMode, setCaptureMode] = useState<CaptureMode>("none");
  const [showHelp, setShowHelp] = useState(false);
  const [pendingSearch, setPendingSearch] = useState(false);
  const [pendingAdd, setPendingAdd] = useState<string | null>(null);
  const [playlistsDepth, setPlaylistsDepth] =
    useState<PlaylistsDepth>("sets");

  // After a rescan: songs dropped into the folder by hand are converted by
  // the rules in the config (see library/auto-convert), with one calm line to
  // say so.
  const convertAdded = useCallback(
    (cfg: Config, library: LibraryStore, queue: DownloadQueue, playback: Playback) => {
      void autoConvertAdded({
        library,
        config: cfg,
        busy: () => queue.activeCount > 0,
        playing: () => playback.getState().track?.filePath,
        ensureTools: () => ensureFfmpeg(),
        signal: convertAbort.current.signal,
      })
        .then((line) => {
          if (!line) return;
          setMpvStatus(line);
          if (mpvStatusTimer.current) clearTimeout(mpvStatusTimer.current);
          mpvStatusTimer.current = setTimeout(() => setMpvStatus(null), 8000);
        })
        .catch(() => {});
    },
    [],
  );

  useEffect(() => {
    if (booting.current) return;
    booting.current = true;
    void (async () => {
      // A config file a hand edit broke stops the start with its own
      // message: running on the defaults would point at the wrong folder.
      const cfg = await loadConfig(undefined, true);
      // A link passed on the command line means the user has self-onboarded:
      // skip the welcome tour and drop straight into downloading it (the
      // config write below persists the flag).
      if (initialAdd) cfg.firstRunComplete = true;
      // One process owns the library and queue. A background `sndcli add`
      // holding them saves its queue and steps aside, and the restore below
      // then carries that queue on in plain sight. Settled before the library
      // loads, so nothing read here goes stale under the other writer.
      if (!hold.current) hold.current = await holdForDashboard();
      const library = await LibraryStore.load();
      // One-time layout migration (pre-owner files move into their handle
      // folder) must finish before anything reads the library; the existence
      // cache it fills feeds the deferred reconcile below so each file is
      // still stat'd only once per boot.
      const exists = new Map<string, boolean>();
      await migrateOwnerLayout(library, cfg, exists);
      // Library is now the source of truth, so drop the legacy yt-dlp archive.
      void fs.rm(legacyArchiveFile, { force: true }).catch(() => {});
      const binaries = await ensureBinaries(setStatus);
      const playback = new Playback(binaries.mpv);
      playback.live = (t) => library.get(t.id) ?? t;

      // Recently played: record every track the player actually starts,
      // including auto-advance and next/prev, not just explicit picks.
      const history = await PlayHistory.load();
      let lastPlayedId: string | undefined;

      const lastId = history.ids()[0];
      if (lastId) {
        const lastTrack = library.all().find((t) => t.id === lastId);
        if (lastTrack) {
          // Reconcile now runs behind the first paint, so a file deleted
          // while the app was closed hasn't been pruned yet; one stat keeps
          // the resume from loading a dead row (and feeds the exists cache
          // so the deferred reconcile doesn't stat it again).
          let present = exists.get(lastTrack.filePath);
          if (present === undefined) {
            present = await fs
              .access(lastTrack.filePath)
              .then(() => true)
              .catch(() => false);
            exists.set(lastTrack.filePath, present);
          }
          if (present) {
            lastPlayedId = lastTrack.id;
            void playback
              .play(lastTrack, [lastTrack], 0, true)
              .catch(() => {});
          }
        }
      }

      playback.on("state", (s: PlaybackState) => {
        const id = s.track?.id;
        if (id && id !== lastPlayedId) {
          lastPlayedId = id;
          history.record(id);
        }
      });

      // Backfill durations the player discovers: adopted files never carry
      // one (adoption can't know it without probing audio), so their rows
      // render no time. mpv reports the real duration on load; teach the
      // library once per track and the row shows a time forever.
      let lastHealedId: string | undefined;
      playback.on("state", (s: PlaybackState) => {
        const id = s.track?.id;
        if (!id || s.duration <= 0 || id === lastHealedId) return;
        const entry = library.get(id);
        if (!entry || entry.durationSec !== undefined) return;
        lastHealedId = id;
        void library
          .upsert({ ...entry, durationSec: s.duration })
          .catch(() => {});
      });

      // Auto-install mpv in the background so the rich player "just works".
      // Retried on every launch while it's missing: a one-time flag here once
      // left playback silently broken forever after a single failed attempt.
      if (!binaries.mpv) {
        const failed = (): void => {
          // One calm line, then quiet again: the NowPlayingBar hint stays the
          // durable nudge while songs keep opening in the OS default app.
          setMpvStatus(
            "Couldn't set up the player, songs open in your default app",
          );
          if (mpvStatusTimer.current) clearTimeout(mpvStatusTimer.current);
          mpvStatusTimer.current = setTimeout(() => setMpvStatus(null), 8000);
        };
        void ensureMpvInstalled(setMpvStatus)
          .then((p) => {
            if (p) {
              setMpvStatus(null);
              playback.enableMpv(p);
            } else if (process.platform === "linux") {
              // Linux never auto-installs (needs sudo); the install hint is
              // the durable surface there, so saying "couldn't set up" about
              // an attempt we never made would just be noise.
              setMpvStatus(null);
            } else {
              failed();
            }
          })
          .catch(failed);
      }

      // Downloads hard-gate on the audio engine (fetched in the background by
      // ensureBinaries); undefined keeps the default concurrency.
      const queue = new DownloadQueue(cfg, library, undefined, () =>
        ensureFfmpeg(),
      );
      // Bring back last session's queue; pending items resume from their .part.
      queue.restore(await loadQueue());

      // Check for a newer yt-dlp on every boot (a stale extractor turns every
      // download from a source into "failed"). Async and silent: a newer
      // binary is staged, then promoted right away unless a download is
      // already running the current one (then it applies next launch).
      // Offline stays completely normal.
      if (cfg.ytdlpAutoUpdate !== false) {
        void maybeUpdateYtDlp()
          .then(async (staged) => {
            if (staged && queue.stats().downloading === 0) {
              await finalizeStagedYtDlp();
            }
          })
          .catch(() => {});
      }
      // From here the hold's tick takes in the links `sndcli add` hands over.
      hold.current.serve(queue);
      setConfigState(cfg);
      setBoot({ library, binaries, queue, playback, history });
      // Silent drift hygiene (drop dead entries + dupes) runs behind the
      // first paint: a full music-dir walk on a big library kept the user on
      // the boot spinner, and every heal bumps the library version so the UI
      // catches up on its own. It holds the same in-flight flag runReconcile
      // checks, so a focus-triggered run can't overlap it. A failure stays
      // silent: the app is fully usable with a stale index, the next
      // section-focus reconcile retries anyway, and throwing the setup-error
      // screen over a working session (with the r retry gated off once boot
      // is set) would be worse than the drift.
      if (!reconciling.current) {
        reconciling.current = true;
        void reconcileLibrary(library, exists, cfg.libraryDir)
          .then((r) => {
            if (r.prunedMissing > 0) history.retain((id) => library.has(id));
          })
          .catch(() => {})
          .finally(() => {
            lastReconcile.current = Date.now();
            reconciling.current = false;
            convertAdded(cfg, library, queue, playback);
          });
      }
      if (initialAdd) {
        setSection("download");
        setRegion("content");
        setPendingAdd(initialAdd);
      }
      // In line with every later write (see setConfig), so none overtakes it.
      writeConfig(() => cfg);
    })()
      .catch((e: unknown) => {
        // A dashboard that could not finish setup cannot take links in, so it
        // lets go of the library: an `sndcli add` then runs on its own instead
        // of waiting on this screen. A retry claims again.
        hold.current?.release();
        hold.current = null;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        booting.current = false;
      });
    // Boot once per attempt (r on the setup-failed screen bumps bootAttempt);
    // initialAdd is fixed for the process lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootAttempt]);

  useEffect(
    () => () => {
      boot?.queue.suspend();
      // Library writes are debounced; flush synchronously so a mutation made
      // in the last half second still lands before the process goes away.
      boot?.library.flushSync();
      boot?.playback.quit();
    },
    [boot],
  );

  // The hold's tick (see holdForDashboard): the claim's heartbeat, and the
  // inbox for links `sndcli add` hands over. From mount, since a first run can
  // spend longer fetching tools than a claim may sit untouched.
  useEffect(() => {
    const timer = setInterval(
      () => void hold.current?.tick().catch(() => {}),
      TICK_MS,
    );
    return () => clearInterval(timer);
  }, []);

  // Keep the library in step with disk without a restart: re-link files the
  // user moved or reorganized inside the library folder, adopt hand-added
  // audio, prune real deletions, and dedupe. Runs when landing on a
  // library-backed section, guarded so runs never stack and coalesced so rapid
  // tab-hops don't restat. The folder rescan is readdir-only, so a run that
  // finds no drift stays cheap.
  const reconciling = useRef(false);
  const lastReconcile = useRef(0);
  const runReconcile = useCallback(() => {
    const library = boot?.library;
    if (!library || reconciling.current || converting()) return;
    if (Date.now() - lastReconcile.current < 5_000) return;
    reconciling.current = true;
    void (async () => {
      // A change made with `sndcli config` comes in first, as if made here
      // (but not written), so the tabs, the rescan and the convert follow it.
      const disk = await changedOnDisk(() => lastConfig.current, writes.current);
      if (disk) {
        setConfigState(disk);
        boot.queue.updateConfig(disk);
      }
      const cfg = disk ?? config;
      try {
        // A fresh cache per run so the missing-check and prune passes share
        // stats (one access per track, not two), while each run still sees
        // current disk.
        const r = await reconcileLibrary(library, new Map<string, boolean>(), cfg?.libraryDir);
        // Only touch recently-played when a prune actually removed tracks, so
        // a reconcile that changed nothing writes nothing.
        if (r.prunedMissing > 0) boot.history.retain((id) => library.has(id));
      } finally {
        lastReconcile.current = Date.now();
        reconciling.current = false;
        if (cfg) convertAdded(cfg, library, boot.queue, boot.playback);
      }
    })().catch(() => {});
  }, [boot, config, convertAdded]);

  useEffect(() => {
    if (
      section === "library" ||
      section === "playlists" ||
      section === "history"
    ) {
      runReconcile();
    }
  }, [section, runReconcile]);

  const quitAll = useCallback(() => {
    convertAbort.current.abort();
    boot?.queue.suspend();
    boot?.library.flushSync();
    boot?.playback.quit();
    hold.current?.release();
    exit();
  }, [boot, exit]);

  const welcome = config ? !config.firstRunComplete : true;

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        quitAll();
        return;
      }
      // A TextField owns the whole keyboard while the user is typing.
      if (captureMode === "text") return;
      // While the cheatsheet is up, any key dismisses it and nothing else fires.
      if (showHelp) {
        setShowHelp(false);
        return;
      }
      if (input === "?") {
        setShowHelp(true);
        return;
      }
      const pb = boot?.playback;
      // Player transport runs before pane/section keys so downloads never
      // steal space/k, j/l, n/p, etc. (text capture already returned above).
      if (pb) {
        // k pauses everywhere space does, including pickers (where space is
        // busy toggling rows): that's the point of having two pause keys.
        const transport =
          input === " " || input === "k"
            ? input === "k" || !shouldBlockPlayerSpace(captureMode)
            : playerCanControl(pb) &&
              (input === "n" ||
                input === "p" ||
                input === "0" ||
                input === "," ||
                input === "." ||
                input === "+" ||
                input === "=" ||
                input === "-" ||
                input === "_" ||
                input === "j" ||
                input === "l" ||
                key.leftArrow ||
                key.rightArrow);
        if (transport) {
          if (input === " " || input === "k") void pb.togglePause();
          else handlePlayerTransport(pb, input, key);
          return;
        }
        if (
          handlePlayerMode(
            pb,
            input,
            playTrack,
            boot?.library.all() ?? [],
          )
        ) {
          return;
        }
      }
      if (key.tab) {
        setRegion(region === "sidebar" ? "content" : "sidebar");
        return;
      }
      if (key.escape) {
        // Pickers and drill-down views run their own esc (back one step), so
        // the global one stays out.
        if (captureMode === "picker" || captureMode === "esc") return;
        if (region === "content") setRegion("sidebar");
        return;
      }
      // q quits from anywhere (typing is excluded by the text-capture return
      // above): no picker or drill-down uses the letter, and quitting is
      // always safe since the queue suspends and persists.
      if (input === "q") {
        quitAll();
        return;
      }
      if (captureMode === "none") {
        // Digits jump straight to a section, no sidebar round-trip.
        const jump = sectionForDigit(input);
        if (jump) {
          setSection(jump);
          setRegion("content");
          return;
        }
        // Search is one key away from anywhere: land in the Library with the
        // search box already open. Sections with their own search (playlists,
        // history) or paste (download) keep "/" local via this guard.
        if (input === "/") {
          if (
            section === "playlists" ||
            section === "download" ||
            section === "history"
          )
            return;
          setSection("library");
          setRegion("content");
          setPendingSearch(true);
          return;
        }
      }
    },
    { isActive: isRawModeSupported && !welcome && !!boot },
  );

  // First-run setup can fail before anything exists (no network yet): r
  // retries the whole bootstrap, q quits. Only live on that error screen, so
  // it never overlaps the main handler above.
  useInput(
    (input) => {
      if (input === "r") {
        setError(null);
        setStatus("Getting your music ready…");
        setBootAttempt((n) => n + 1);
      } else if (input === "q") {
        exit();
      }
    },
    { isActive: isRawModeSupported && error !== null && !boot },
  );

  const setConfig = useCallback(
    (c: Config) => {
      const prev = lastConfig.current;
      setConfigState(c);
      boot?.queue.updateConfig(c);
      // Only what this change touched is written, so a setting that
      // `sndcli config` changed while this dashboard was open stays.
      const changes = prev ? changedKeys(prev, c) : c;
      writeConfig((disk) => ({ ...disk, ...changes }));
    },
    [boot],
  );

  const playTrack = useCallback(
    (t: Track, list?: Track[]) => {
      void boot?.playback.play(t, list ?? [t]);
    },
    [boot],
  );

  const store: Store | null = useMemo(() => {
    if (!boot || !config) return null;
    return {
      config,
      setConfig,
      library: boot.library,
      binaries: boot.binaries,
      queue: boot.queue,
      playback: boot.playback,
      history: boot.history,
      section,
      setSection,
      // While the cheatsheet is up, no pane owns the keyboard: every handler
      // gated on "content"/"sidebar" goes inactive without per-component edits.
      region: showHelp ? "help" : region,
      setRegion,
      captureMode,
      setCaptureMode,
      playlistsDepth,
      setPlaylistsDepth,
      pendingSearch,
      setPendingSearch,
      pendingAdd,
      setPendingAdd,
      mpvStatus,
      listRows,
      compact,
      contentWidth,
      cols,
      rows,
      playTrack,
    };
  }, [
    boot,
    config,
    section,
    region,
    showHelp,
    captureMode,
    playlistsDepth,
    pendingSearch,
    pendingAdd,
    mpvStatus,
    listRows,
    compact,
    contentWidth,
    cols,
    rows,
    setConfig,
    playTrack,
  ]);

  if (error) {
    // Almost always a first run with no network: stay calm, offer a retry.
    // The one other cause names itself: a config file that will not parse.
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <Text color={COLOR.warn}>
          {error.startsWith(configFile)
            ? error
            : "Couldn't set up the audio tools. Check your connection, or install yt-dlp and ffmpeg with your package manager."}
        </Text>
        <Box marginTop={1}>
          <Text wrap="truncate-end">
            <Text color={COLOR.alt}>r</Text>
            <Text dimColor> Try again</Text>
            <Text dimColor>{`  ${ICON.dot}  `}</Text>
            <Text color={COLOR.alt}>q</Text>
            <Text dimColor> Quit</Text>
          </Text>
        </Box>
      </Box>
    );
  }

  if (!store) {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        {showLogo ? <Logo /> : null}
        <Box marginTop={1}>
          <Spinner label={status} />
        </Box>
      </Box>
    );
  }

  const ruleWidth = Math.max(10, cols - 2);

  return (
    <StoreContext.Provider value={store}>
      <Box flexDirection="column" paddingX={1}>
        <Box justifyContent="space-between">
          {showLogo ? <Logo /> : null}
          {mpvStatus ? <Text dimColor>{mpvStatus}</Text> : null}
        </Box>
        {showTopRule ? <Rule width={ruleWidth} /> : null}

        {welcome ? (
          <Box marginTop={1}>
            <Welcome />
          </Box>
        ) : (
          <>
            {showHelp ? (
              // A self-sizing modal: rendered outside the fixed-height body so
              // it is never vertically compressed. The body below stays mounted
              // (display none) so in-progress state (fetched playlists, a
              // half-made selection) survives opening the cheatsheet.
              <Box marginTop={1}>
                <HelpOverlay />
              </Box>
            ) : null}
            <Box
              height={bodyH}
              marginTop={compact ? 0 : 1}
              display={showHelp ? "none" : "flex"}
            >
              <Sidebar />
              <Box
                flexGrow={1}
                flexDirection="column"
                borderStyle={region === "content" ? "bold" : "single"}
                borderColor={region === "content" ? COLOR.accent : RULE}
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                paddingLeft={2}
              >
                <Content section={section} />
              </Box>
            </Box>
            <Box
              flexDirection="column"
              display={showHelp ? "none" : "flex"}
            >
            {showDivider ? <Rule width={ruleWidth} /> : null}
            <NowPlayingBar />
            {showFooter ? (
              <Footer
                hints={footerHints(region, section, playlistsDepth)}
              />
            ) : null}
            </Box>
          </>
        )}
      </Box>
    </StoreContext.Provider>
  );
}
