// JOURNAL-CR — how a task-log line is SHOWN. Some commands rewrite their
// progress in place with carriage returns (dpkg: "(Reading database ... 5%\r
// (Reading database ... 10%\r…"): the agent splits the log on "\n" only, so
// such a line arrives as ONE line holding every intermediate state. A terminal
// shows only what is left after the last "\r" — so does the journal.
// Display only: the stored log, the line count and the offsets (NUM-LOG) are
// unchanged.

/** The text a terminal would show for this line: its last non-empty "\r" segment. */
export function terminalLine(line: string): string {
  if (!line.includes("\r")) return line;
  const parts = line.split("\r");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] !== "") return parts[i];
  }
  return "";
}
