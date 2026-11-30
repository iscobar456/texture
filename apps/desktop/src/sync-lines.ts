import type { Text } from "@codemirror/state";

/**
 * amsmath reads these environments' whole body first and typesets it at `\end{...}`, so SyncTeX credits everything
 * inside them to the `\end` line. A line inside one stands for that line.
 */
const COLLECTED = /^(align|alignat|flalign|gather|multline|split|xalignat|xxalignat)\*?$/;

/** How far to look for an enclosing environment, and for a nearby line with text of its own. */
const ENV_REACH = 400;
const NEAR_REACH = 3;

const ENV_TOKEN = /\\(begin|end)\s*\{([^}]*)\}/g;

/** `\begin`/`\end` tokens on a line, ignoring comments. */
function envTokens(text: string): { begin: boolean; name: string }[] {
  const code = text.replace(/(^|[^\\])%.*/, "$1");
  return [...code.matchAll(ENV_TOKEN)].map((m) => ({ begin: m[1] === "begin", name: m[2].trim() }));
}

/** The `\end` line of the innermost collected environment around `line`, if any. */
function collectedEnd(doc: Text, line: number): number | null {
  const open = new Map<string, number>(); // ends seen walking up, not yet matched by their begin
  for (let n = line; n >= Math.max(1, line - ENV_REACH); n--) {
    for (const t of envTokens(doc.line(n).text).reverse()) {
      if (!t.begin) {
        if (n !== line) open.set(t.name, (open.get(t.name) ?? 0) + 1);
        continue;
      }
      const pending = open.get(t.name) ?? 0;
      if (pending) { open.set(t.name, pending - 1); continue; }
      if (!COLLECTED.test(t.name)) continue; // encloses the cursor (a matrix, say); keep looking outward
      // Found it: walk down to its matching \end.
      let depth = 0;
      for (let m = n; m <= Math.min(doc.lines, n + ENV_REACH); m++) {
        for (const u of envTokens(doc.line(m).text)) {
          if (u.name !== t.name) continue;
          depth += u.begin ? 1 : -1;
          if (depth === 0) return m;
        }
      }
      return null;
    }
  }
  return null;
}

/**
 * The line whose SyncTeX spans stand for `line`: itself if it produced text; else the end of the amsmath environment
 * it sits in; else the nearest line within a few that produced text (the next one first: what an opening line
 * starts usually follows it). Null when nothing is close (the preamble, say).
 */
export function syncLineFor(doc: Text, line: number, has: (line: number) => boolean): number | null {
  if (has(line)) return line;
  const end = collectedEnd(doc, line);
  if (end !== null && has(end)) return end;
  for (let d = 1; d <= NEAR_REACH; d++) {
    if (line + d <= doc.lines && has(line + d)) return line + d;
    if (line - d >= 1 && has(line - d)) return line - d;
  }
  return null;
}
