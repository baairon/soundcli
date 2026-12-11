import { Box, Text } from "ink";
import stringWidth from "string-width";
import { useStore } from "../store";
import { truncate } from "../../util/format";
import { COLOR } from "../theme";

interface HeaderProps {
  title: string;
  /** Dim text shown after the title, e.g. a count. */
  subtitle?: string;
  /** Accent the title when this pane currently owns the keyboard. */
  focused?: boolean;
}

/** A consistent section title used across every content pane. */
export function Header({ title, subtitle, focused }: HeaderProps) {
  const { contentWidth } = useStore();
  // Always one line: the list below is sized to it. A long title (an open
  // playlist's name) gives way to the subtitle, down to a few words.
  const room = Math.max(16, contentWidth - (subtitle ? stringWidth(subtitle) + 2 : 0));
  return (
    <Box marginBottom={1}>
      <Text wrap="truncate-end">
        <Text bold color={focused ? COLOR.accent : COLOR.text}>
          {truncate(title, room)}
        </Text>
        {subtitle ? <Text dimColor>{`  ${subtitle}`}</Text> : null}
      </Text>
    </Box>
  );
}
