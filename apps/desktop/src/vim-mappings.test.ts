import { describe, expect, it } from "vitest";
import { DEFAULT_VIM_MAPPINGS, parseVimMappings } from "./vim-mappings";

const parse = (text: string) => parseVimMappings(text);

describe("parseVimMappings", () => {
  it("accepts the default file, which is all comments", () => {
    expect(parse(DEFAULT_VIM_MAPPINGS)).toEqual({ lines: [], errors: [] });
  });

  it("reads mappings with their mode, keeping spaces in the right side", () => {
    const { lines, errors } = parse([
      "inoremap jk <Esc>",
      ":nnoremap <silent> Y y$",
      "vmap <C-c> \"+y",
      "map ,s :s/a b/c/<CR>",
    ].join("\n"));
    expect(errors).toEqual([]);
    expect(lines).toEqual([
      { kind: "map", lhs: "jk", rhs: "<Esc>", ctx: "insert", noremap: true },
      { kind: "map", lhs: "Y", rhs: "y$", ctx: "normal", noremap: true },
      { kind: "map", lhs: "<C-c>", rhs: "\"+y", ctx: "visual", noremap: false },
      { kind: "map", lhs: ",s", rhs: ":s/a b/c/<CR>", ctx: undefined, noremap: false },
    ]);
  });

  it("substitutes the leader in force at each line", () => {
    const { lines } = parse([
      "nnoremap <leader>a A",
      'let mapleader = ","',
      "nnoremap <Leader>w :w<CR>",
      'let mapleader=" "',
      "nnoremap <leader>q :q<CR>",
    ].join("\n"));
    expect(lines.map((l) => l.kind === "map" && l.lhs)).toEqual(["\\a", ",w", "<Space>q"]);
  });

  it("unmap and mapclear only remove mappings made above them", () => {
    const { lines, errors } = parse(["nmap a b", "imap c d", "nunmap a", "nunmap x", "imap e f", "imapclear", "nmap g h"].join("\n"));
    expect(lines.map((l) => l.kind === "map" && l.lhs)).toEqual(["g"]);
    expect(errors).toEqual(["Line 4: no mapping for x above this line (built-in keys can't be unmapped)"]);
  });

  it("reads the supported set options and reports the rest", () => {
    const { lines, errors } = parse("set lmap=ab nopcre\nset relativenumber tw=80\nset pcre=1\nset langmap");
    expect(lines).toEqual([
      { kind: "set", name: "langmap", value: "ab" },
      { kind: "set", name: "pcre", value: false },
    ]);
    expect(errors).toEqual([
      'Line 2: the "relativenumber" option isn\'t supported here (only pcre and langmap)',
      'Line 2: the "tw" option isn\'t supported here (only pcre and langmap)',
      "Line 3: pcre is on/off: write set pcre or set nopcre",
      "Line 4: langmap needs a value, e.g. set langmap=…",
    ]);
  });

  it("reports what it can't do, by line, and keeps the good lines", () => {
    const { lines, errors } = parse("syntax on\nnnoremap <expr> j v:count ? 'j' : 'gj'\nnmap :W :w\ninoremap jk\nnmap Q gq");
    expect(lines).toHaveLength(1);
    expect(errors).toEqual([
      'Line 1: "syntax" isn\'t supported (only mappings, let mapleader and a few set options)',
      "Line 2: <expr> mappings aren't supported",
      "Line 3: mapping ex commands (:W) isn't supported",
      "Line 4: inoremap needs keys and what they do, e.g. inoremap jk <Esc>",
    ]);
  });
});

describe("applyVimMappings", () => {
  it("applies to the real library, again and again, and puts changed options back", async () => {
    const { applyVimMappings } = await import("./vim-mappings");
    const { Vim } = await import("@replit/codemirror-vim");
    expect(Vim.getOption("pcre")).toBe(true);
    const { lines } = parse("inoremap jk <Esc>\nset nopcre");
    expect(applyVimMappings(lines)).toEqual([]);
    expect(Vim.getOption("pcre")).toBe(false);
    expect(applyVimMappings(lines)).toEqual([]);
    expect(applyVimMappings([])).toEqual([]);
    expect(Vim.getOption("pcre")).toBe(true); // the line went, so the default is back
  });
});
