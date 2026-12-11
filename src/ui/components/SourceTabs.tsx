import { useRef } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import type { CategoryKey } from "../../library/categories";
import { truncate } from "../../util/format";
import { useStore } from "../store";
import { COLOR } from "../theme";

/** "all", or one tab (see library/categories). */
export type SourceFilter = "all" | CategoryKey;

interface SourceTabsProps {
  tabs: SourceFilter[];
  active: SourceFilter;
  count: (tab: SourceFilter) => number;
  label: (tab: CategoryKey) => string;
}

const GAP = "   ";
/** Shown at an edge that has tabs scrolled out of view. */
const MORE_LEFT = "‹ ";
const MORE_RIGHT = " ›";

/**
 * Which tabs to show when they do not all fit in `room` columns: the bar is
 * one row that scrolls sideways. The window starts where it last stood
 * (`from`) and moves only as far as it must to keep the active tab in view,
 * then takes every further tab that fits.
 */
export function tabWindow(
  widths: readonly number[],
  active: number,
  room: number,
  from = 0,
): { start: number; end: number } {
  const last = widths.length - 1;
  const span = (start: number, end: number): number => {
    let w = (start > 0 ? MORE_LEFT.length : 0) + (end < last ? MORE_RIGHT.length : 0);
    for (let i = start; i <= end; i++) w += widths[i]! + (i > start ? GAP.length : 0);
    return w;
  };
  if (span(0, last) <= room) return { start: 0, end: last };
  let start = Math.max(0, Math.min(from, active));
  while (start < active && span(start, active) > room) start++;
  let end = active;
  while (end < last && span(start, end + 1) <= room) end++;
  while (start > 0 && span(start - 1, end) <= room) start--;
  return { start, end };
}

/** Tab bar shared by Library, Playlists and History (All · YouTube · …). */
export function SourceTabs({ tabs, active, count, label }: SourceTabsProps) {
  const { contentWidth } = useStore();
  // Where the bar last stood, so stepping through tabs scrolls it smoothly.
  const from = useRef(0);

  const cells = tabs.map((tb) => {
    const total = ` ${count(tb)}`;
    // A name alone never outgrows the row, whatever a rule calls its tab.
    const room = contentWidth - MORE_LEFT.length - MORE_RIGHT.length - total.length;
    return { tb, total, name: truncate(tb === "all" ? "All" : label(tb), Math.max(1, room)) };
  });
  const { start, end } = tabWindow(
    cells.map((c) => stringWidth(c.name) + c.total.length),
    Math.max(0, tabs.indexOf(active)),
    contentWidth,
    from.current,
  );
  from.current = start;

  return (
    <Box flexShrink={0}>
      <Text wrap="truncate-end">
        {start > 0 ? <Text dimColor>{MORE_LEFT}</Text> : null}
        {cells.slice(start, end + 1).map(({ tb, name, total }, i) => {
          const here = tb === active;
          return (
            <Text key={tb}>
              {i > 0 ? GAP : ""}
              <Text
                color={here ? COLOR.accent : undefined}
                dimColor={!here}
                bold={here}
              >
                {name}
              </Text>
              <Text dimColor>{total}</Text>
            </Text>
          );
        })}
        {end < tabs.length - 1 ? <Text dimColor>{MORE_RIGHT}</Text> : null}
      </Text>
    </Box>
  );
}
