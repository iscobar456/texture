import { Vim } from "@replit/codemirror-vim";

/**
 * The user's Vim mappings file: vimrc-style lines, but only the part of a vimrc the Vim library can act on
 * (mappings, `let mapleader`, and its few `set` options). It is a synced config file like the snippets file
 * (`.config/vim.toml` on disk despite the name; the text is not TOML). Unsupported lines are reported, not guessed at.
 */
export const VIM_CONFIG = "vim";

export const DEFAULT_VIM_MAPPINGS = `" Vim mappings: used when Settings → Editing is set to Vim. Syncs with your account.
"
" Texture's Vim mode understands only part of a vimrc:
"   map, nmap, vmap, xmap, imap, omap and their noremap forms, e.g.  inoremap jk <Esc>
"   unmap and mapclear (and nunmap, nmapclear, ...), for mappings made earlier in this file
"   let mapleader = ","    (then <leader> works in mappings; the default leader is \\)
"   set pcre / set nopcre (Perl-style search patterns), set langmap=...
" Anything else (plugins, autocmd, functions, most set options) is reported as a problem and skipped.
" Lines starting with " are comments.

" inoremap jk <Esc>
" nnoremap j gj
" nnoremap k gk
" nnoremap Y y$
" let mapleader = " "
" nnoremap <leader>w :w<CR>
`;

/**
 * What the file asks for, already resolved: leader substituted, mode chosen, and unmap/mapclear applied to the
 * mappings above them. (Those never reach the library: its mapclear tells user mappings from built-in ones by
 * counting, so unmapping a built-in key would make every later reapply drop another built-in.)
 */
export type VimLine =
  | { kind: "map"; lhs: string; rhs: string; ctx?: string; noremap: boolean }
  | { kind: "set"; name: string; value: string | boolean };

const MODES: Record<string, string | undefined> = { "": undefined, n: "normal", v: "visual", x: "visual", i: "insert", o: "operatorPending" };
/**
 * Options the library keeps globally, by every name `set` accepts for them. (Its textwidth and filetype belong to
 * one editor and are ignored when set any other way, so a file can't set them.)
 */
const OPTIONS: Record<string, string> = {
  pcre: "pcre",
  langmap: "langmap", lmap: "langmap",
  insertmodeesckeystimeout: "insertModeEscKeysTimeout",
};
const BOOLEAN_OPTIONS = new Set(["pcre"]);
/** Modifiers that change nothing here; <expr> would, so it is refused. */
const HARMLESS = /^<(silent|buffer|nowait|unique|special)>$/i;

/** Reads the file. Each problem names its line; good lines are kept even when others are bad. */
export function parseVimMappings(text: string): { lines: VimLine[]; errors: string[] } {
  const lines: VimLine[] = [];
  const errors: string[] = [];
  let leader = "\\";
  const drop = (gone: (m: Extract<VimLine, { kind: "map" }>) => boolean) => {
    for (let k = lines.length - 1; k >= 0; k--) {
      const l = lines[k];
      if (l.kind === "map" && gone(l)) lines.splice(k, 1);
    }
  };
  text.split("\n").forEach((raw, i) => {
    const at = `Line ${i + 1}`;
    const line = raw.trim().replace(/^:+\s*/, "");
    if (!line || line.startsWith('"')) return;
    const [, cmd = "", rest = ""] = /^(\S+)\s*(.*)$/.exec(line) ?? [];

    const lead = /^let\s+mapleader\s*=\s*(["'])(.*)\1\s*$/.exec(line);
    if (lead) {
      leader = lead[2] === "\\<Space>" || lead[2] === " " ? "<Space>" : lead[2];
      if (!leader) errors.push(`${at}: mapleader can't be empty`);
      return;
    }

    const map = /^([nvxio]?)(nore)?map$/.exec(cmd);
    if (map) {
      let args = rest.split(/\s+/);
      while (args.length && HARMLESS.test(args[0])) args = args.slice(1);
      if (/^<expr>$/i.test(args[0] ?? "")) return void errors.push(`${at}: <expr> mappings aren't supported`);
      const lhs = args[0];
      // The right side is the rest of the line, spaces included (the library's own :map would cut it at the first).
      const rhs = lhs ? rest.slice(rest.indexOf(lhs) + lhs.length).trim() : "";
      if (!lhs || !rhs) return void errors.push(`${at}: ${cmd} needs keys and what they do, e.g. ${cmd} jk <Esc>`);
      // That would define an ex command, which mapclear never removes, so it would outlive its line.
      if (lhs.startsWith(":")) return void errors.push(`${at}: mapping ex commands (${lhs}) isn't supported`);
      lines.push({ kind: "map", lhs: withLeader(lhs, leader), rhs: withLeader(rhs, leader), ctx: MODES[map[1]], noremap: !!map[2] });
      return;
    }
    const unmap = /^([nvxio]?)unmap$/.exec(cmd);
    if (unmap) {
      const lhs = rest.split(/\s+/).find((a) => a && !HARMLESS.test(a));
      if (!lhs) return void errors.push(`${at}: ${cmd} needs the keys to unmap`);
      const keys = withLeader(lhs, leader);
      const ctx = MODES[unmap[1]];
      const before = lines.length;
      drop((l) => l.lhs === keys && (ctx === undefined || l.ctx === ctx));
      if (lines.length === before) errors.push(`${at}: no mapping for ${lhs} above this line (built-in keys can't be unmapped)`);
      return;
    }
    const clear = /^([nvxio]?)mapclear$/.exec(cmd);
    if (clear) {
      const ctx = MODES[clear[1]];
      return void drop((l) => ctx === undefined || l.ctx === ctx);
    }

    if (cmd === "set" || cmd === "se" || cmd === "setglobal" || cmd === "setlocal") {
      if (!rest) return void errors.push(`${at}: set needs an option`);
      for (const arg of rest.split(/\s+/)) {
        const [, no = "", key = "", , value] = /^(no)?([^=]+)(=(.*))?$/.exec(arg) ?? [];
        const name = OPTIONS[(no + key).toLowerCase()] ?? (no ? OPTIONS[key.toLowerCase()] : undefined);
        const negated = !OPTIONS[(no + key).toLowerCase()] && !!no;
        if (!name) {
          errors.push(`${at}: the "${(no + key)}" option isn't supported here (only pcre and langmap)`);
          continue;
        }
        if (BOOLEAN_OPTIONS.has(name)) {
          if (value !== undefined) errors.push(`${at}: ${name} is on/off: write set ${name} or set no${name}`);
          else lines.push({ kind: "set", name, value: !negated });
        } else if (value === undefined || negated) {
          errors.push(`${at}: ${name} needs a value, e.g. set ${name}=…`);
        } else {
          lines.push({ kind: "set", name, value });
        }
      }
      return;
    }
    errors.push(`${at}: "${cmd}" isn't supported (only mappings, let mapleader and a few set options)`);
  });
  return { lines, errors };
}

/** `<leader>` (any case) becomes the leader in force at that line, as in Vim. */
function withLeader(keys: string, leader: string): string {
  return keys.replace(/<leader>/gi, leader);
}

/** Option values before this file first changed them, so dropping a `set` line puts the default back. */
const originalOptions = new Map<string, unknown>();

/**
 * Makes the given lines the active mappings: every earlier user mapping goes first, so lines removed from the file
 * stop working. Returns problems the library reported while applying (a bad langmap, say).
 */
export function applyVimMappings(lines: VimLine[]): string[] {
  const errors: string[] = [];
  Vim.mapclear();
  for (const [name, value] of originalOptions) Vim.setOption(name, value);
  for (const l of lines) {
    try {
      if (l.kind === "map") (l.noremap ? Vim.noremap : Vim.map)(l.lhs, l.rhs, l.ctx as string);
      else {
        if (!originalOptions.has(l.name)) originalOptions.set(l.name, Vim.getOption(l.name));
        const value = l.name === "insertModeEscKeysTimeout" ? Number(l.value) : l.value;
        if (typeof value === "number" && !Number.isInteger(value)) throw new Error(`${l.name} needs a whole number`);
        const r: unknown = Vim.setOption(l.name, value);
        if (r instanceof Error) throw r;
      }
    } catch (e) {
      errors.push(`${l.kind === "set" ? `set ${l.name}` : l.lhs}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return errors;
}
