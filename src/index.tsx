import { render } from "ink";
import { ThemeProvider } from "@inkjs/ui";
import { App } from "./ui/App";
import { uiTheme } from "./ui/theme";
import { parseCliArgs, HELP_TEXT } from "./cli/args";

const ALT_ENTER = "\x1b[?1049h\x1b[H"; // enter alternate screen buffer, home cursor
const ALT_LEAVE = "\x1b[?1049l"; // restore the normal screen

// Terminal tab title: save the shell's title on the xterm title stack, set
// ours, and pop the old one back on exit. Terminals without the stack just
// ignore the push/pop and keep our title, which is still the right look.
const TITLE_PUSH = "\x1b[22;0t";
const TITLE_SET = "\x1b]0;♪ soundcli\x07";
const TITLE_POP = "\x1b[23;0t";

// A music TUI must never die from a stray background async error (e.g. an mpv
// IPC command that rejected after the file unloaded). Swallow unhandled
// rejections and keep playing; writing to stderr would corrupt the Ink render.
process.on("unhandledRejection", () => {});

// A reader that has seen enough (`sndcli library | head`) closes the pipe:
// the rest of the output has nowhere to go, and that is not a failure.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EPIPE") throw err;
});

// A truly-uncaught sync error is fatal, but at least leave the terminal usable
// (restore the normal screen) instead of a garbled alternate buffer.
process.on("uncaughtException", (err) => {
  try {
    if (process.stdout.isTTY) process.stdout.write(ALT_LEAVE);
  } catch {
    // ignore
  }
  console.error(err);
  process.exit(1);
});

async function main(): Promise<void> {
  const command = parseCliArgs(process.argv.slice(2));

  if (command.kind === "version") {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version: string };
    console.log(pkg.version);
    return;
  }

  if (command.kind === "help") {
    console.log(HELP_TEXT);
    return;
  }

  if (command.kind === "invalid") {
    console.error(`${command.why ?? `unknown argument: ${command.arg}`}\n`);
    console.error(HELP_TEXT);
    process.exitCode = command.in ? 2 : 1;
    return;
  }

  if (command.kind === "config") {
    const { runConfig } = await import("./cli/config-cmd");
    process.exit(await runConfig(command));
  }

  if (command.kind === "library") {
    const { runLibrary } = await import("./cli/library-cmd");
    // No process.exit: a long list has to finish writing to a pipe first.
    process.exitCode = await runLibrary(command.json);
    return;
  }

  if (
    command.kind === "add" ||
    command.kind === "watch" ||
    command.kind === "unwatch" ||
    command.kind === "sync"
  ) {
    // No dashboard: nothing on this path may touch the alternate screen.
    // Force-exit like the dashboard does, so a dangling handle can't hold the
    // caller's script open.
    const headless = await import("./cli/headless");
    process.exit(
      await (command.kind === "add"
        ? headless.runAdd(command)
        : command.kind === "watch"
          ? headless.runWatch(command)
          : command.kind === "unwatch"
            ? headless.runUnwatch(command)
            : headless.runSync(command)),
    );
  }

  // Run the dashboard in the alternate screen so it updates in place like a
  // real TUI (no scrollback, no snapping to the bottom on each keystroke).
  const useAlt = Boolean(process.stdout.isTTY);
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    if (useAlt) {
      try {
        process.stdout.write(ALT_LEAVE + TITLE_POP);
      } catch {
        // ignore
      }
    }
  };

  if (useAlt) {
    process.stdout.write(TITLE_PUSH + TITLE_SET + ALT_ENTER);
    process.on("exit", restore);
  }

  try {
    const { waitUntilExit } = render(
      <ThemeProvider theme={uiTheme}>
        <App initialAdd={command.initialAdd} />
      </ThemeProvider>,
    );
    await waitUntilExit();
  } finally {
    restore();
  }

  // Force-exit so dangling handles (timers, mpv, watcher) don't hang the terminal
  process.exit(0);
}

main().catch((err: unknown) => {
  try {
    if (process.stdout.isTTY) process.stdout.write(ALT_LEAVE);
  } catch {
    // ignore
  }
  console.error(err);
  process.exit(1);
});
