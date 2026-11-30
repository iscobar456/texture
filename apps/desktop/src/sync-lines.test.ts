import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { syncLineFor } from "./sync-lines";

// Lines that have SyncTeX records of their own are marked with a trailing "#".
const doc = Text.of([
  /* 1 */ "\\documentclass{article}",
  /* 2 */ "\\begin{document}",
  /* 3 */ "Some text. #",
  /* 4 */ "",
  /* 5 */ "\\begin{align*}",
  /* 6 */ "  a &= \\begin{bmatrix}",
  /* 7 */ "    1 \\\\ 2 % \\end{align*} in a comment",
  /* 8 */ "  \\end{bmatrix} \\\\",
  /* 9 */ "  &= b",
  /* 10 */ "\\end{align*} #",
  /* 11 */ "",
  /* 12 */ "More text. #",
  /* 13 */ "\\begin{itemize}",
  /* 14 */ "\\item one #",
  /* 15 */ "\\end{itemize}",
]);
const has = (n: number) => doc.line(n).text.endsWith("#");

describe("syncLineFor", () => {
  it("keeps a line that produced text", () => {
    expect(syncLineFor(doc, 3, has)).toBe(3);
    expect(syncLineFor(doc, 10, has)).toBe(10);
  });

  it("sends every line of an align, nested matrix included, to its \\end", () => {
    for (const n of [5, 6, 7, 8, 9]) expect(syncLineFor(doc, n, has)).toBe(10);
  });

  it("uses the nearest line with text elsewhere, the next one first", () => {
    expect(syncLineFor(doc, 11, has)).toBe(12);
    expect(syncLineFor(doc, 13, has)).toBe(14);
    expect(syncLineFor(doc, 15, has)).toBe(14);
  });

  it("gives up when nothing is close", () => {
    expect(syncLineFor(Text.of(["\\usepackage{x}", "", "", "", "", "text #"]), 1, (n) => n === 6)).toBeNull();
  });
});
