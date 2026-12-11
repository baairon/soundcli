import { Box, Text } from "ink";
import type { CategoryKey } from "../../library/categories";
import { COLOR } from "../theme";

/** "all", or one tab (see library/categories). */
export type SourceFilter = "all" | CategoryKey;

interface SourceTabsProps {
  tabs: SourceFilter[];
  active: SourceFilter;
  count: (tab: SourceFilter) => number;
  label: (tab: CategoryKey) => string;
}

/** Tab bar shared by Library, Playlists and History (All · YouTube · …). */
export function SourceTabs({ tabs, active, count, label }: SourceTabsProps) {
  return (
    <Box flexShrink={0}>
      {tabs.map((tb, i) => {
        const here = tb === active;
        return (
          <Box key={tb}>
            {i > 0 ? <Text>{"   "}</Text> : null}
            <Text
              color={here ? COLOR.accent : undefined}
              dimColor={!here}
              bold={here}
            >
              {tb === "all" ? "All" : label(tb)}
            </Text>
            <Text dimColor>{` ${count(tb)}`}</Text>
          </Box>
        );
      })}
    </Box>
  );
}
