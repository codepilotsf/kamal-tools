/**
 * lib/menu.js
 *
 * Local terminal TUI built on raw stdin + ANSI escape codes.
 * Runs entirely on the local machine — no SSH, no remote dependencies.
 *
 * Key input uses readline.emitKeypressEvents, which lets Node parse escape
 * sequences into named key objects ({ name: 'up', ctrl: false, … }) instead
 * of us manually reassembling byte sequences.
 *
 * Public API (note: no `host` parameter — all rendering is local):
 *   showMenu(title, items)       → Promise<string|null>   selected tag or null
 *   showMessage(title, message)  → Promise<void>
 *   showConfirm(title, message)  → Promise<boolean>
 *   showTextbox(title, text)     → Promise<void>          scrollable
 *
 * Key handling:
 *   ↑ / k   move up
 *   ↓ / j   move down
 *   Enter   confirm / select
 *   Esc     cancel / close
 *   Ctrl+C  exit the process (handled at every input point)
 */

// ---------------------------------------------------------------------------
// Terminal output
// ---------------------------------------------------------------------------

import * as readline from 'node:readline';

const out = (s) => process.stdout.write(s);

/** Current terminal width (with fallback) */
const cols = () => process.stdout.columns || 80;

/** Current terminal height (with fallback) */
const rows = () => process.stdout.rows || 24;

// ---------------------------------------------------------------------------
// ANSI helpers
// ---------------------------------------------------------------------------

/** Strip ANSI escape sequences to count the visible character width */
const visLen = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').length;

/**
 * Pad a string (possibly containing ANSI codes) so its *visible* width is `w`.
 * Because ANSI codes don't occupy terminal columns we measure with visLen.
 */
const padEnd = (s, w) => {
  const extra = w - visLen(s);
  return extra > 0 ? s + ' '.repeat(extra) : s;
};

// Style helpers — each wraps content and resets after
const S = {
  reset:     '\x1b[0m',
  bold:      (s) => `\x1b[1m${s}\x1b[0m`,
  dim:       (s) => `\x1b[2m${s}\x1b[0m`,
  cyan:      (s) => `\x1b[36m${s}\x1b[0m`,
  yellow:    (s) => `\x1b[33m${s}\x1b[0m`,
  white:     (s) => `\x1b[97m${s}\x1b[0m`,
  gray:      (s) => `\x1b[90m${s}\x1b[0m`,
  // Selected item: bold + cyan
  selected:  (s) => `\x1b[1m\x1b[36m${s}\x1b[0m`,
};

// Cursor + screen control
const cursor = {
  hide:       () => out('\x1b[?25l'),
  show:       () => out('\x1b[?25h'),
  clear:      () => out('\x1b[2J\x1b[H'),
  move:       (r, c) => out(`\x1b[${r};${c}H`),
  clearDown:  () => out('\x1b[J'),
};

// Box-drawing characters
const B = { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│', ml: '├', mr: '┤' };

// ---------------------------------------------------------------------------
// Raw keyboard input
// ---------------------------------------------------------------------------

/**
 * Activate raw mode and keypress event parsing for the duration of a TUI
 * interaction. Returns a cleanup function that restores normal stdin state.
 *
 * readline.emitKeypressEvents patches stdin so that Node's readline layer
 * parses escape sequences into named key objects — e.g. pressing ↑ emits
 * { name: 'up', ctrl: false, … } instead of the raw bytes \x1b[A.
 * This is far more reliable than parsing byte sequences manually.
 */
function enterRawMode() {
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return function exitRawMode() {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  };
}

/**
 * Read a single keypress. Raw mode must already be active.
 * Resolves with a key object: { name, ctrl, meta, shift, sequence }.
 * Common names: 'up', 'down', 'return', 'escape', 'j', 'k', …
 */
function readKey() {
  return new Promise((resolve) => {
    process.stdin.once('keypress', (str, key) => resolve(key ?? { name: str }));
  });
}

// ---------------------------------------------------------------------------
// Box rendering
// ---------------------------------------------------------------------------

/**
 * Build and print a box to stdout. The box is horizontally centered in the
 * terminal and optionally vertically centered.
 *
 * @param {{
 *   title:   string,
 *   lines:   string[],     content rows (may contain ANSI codes)
 *   footer:  string,       hint line at the bottom (dimmed)
 *   width?:  number,       inner content width (default: fit terminal)
 *   vCenter?: boolean,     vertically center the box (default: true)
 * }} opts
 */
function drawBox({ title, lines, footer, width, vCenter = true }) {
  const w       = width ?? Math.min(cols() - 6, 70);
  const hPad    = Math.max(0, Math.floor((cols() - w - 4) / 2));
  const pre     = ' '.repeat(hPad);       // left margin for centering
  const hr      = B.h.repeat(w + 2);

  // Each box row: left-border + space + padded-content + space + right-border
  const row = (content) => `${pre}${B.v} ${padEnd(content, w)} ${B.v}`;

  const boxLines = [
    `${pre}${B.tl}${hr}${B.tr}`,
    row(S.bold(S.white(title.slice(0, w)))),
    `${pre}${B.ml}${hr}${B.mr}`,
    row(''),  // blank line below title
    ...lines.map((l) => row(l)),
    row(''),  // blank line above footer
    ...(footer ? [`${pre}${B.ml}${hr}${B.mr}`, row(S.dim(footer.slice(0, w)))] : []),
    `${pre}${B.bl}${hr}${B.br}`,
  ];

  // Vertical centering: push box down by top-padding blank lines
  if (vCenter) {
    const topPad = Math.max(0, Math.floor((rows() - boxLines.length) / 2));
    cursor.clear();
    out('\n'.repeat(topPad));
  }

  out(boxLines.join('\n') + '\n');
}

// ---------------------------------------------------------------------------
// showMenu
// ---------------------------------------------------------------------------

/**
 * Display an interactive menu. Returns the selected item's `tag`, or null if
 * the user presses Escape.
 *
 * Items may include separator entries: { separator: true }
 * These render as a dim rule and are skipped during navigation.
 *
 * An optional `message` string is rendered as dimmed text above the items.
 *
 * @param {string} title
 * @param {Array<{tag: string, description: string}|{separator: true}>} items
 * @param {{ footer?: string, message?: string }} opts
 * @returns {Promise<string|null>}
 */
export async function showMenu(title, items, {
  footer  = '↑/↓ to navigate  |  ENTER to select  |  ESC to go back',
  message = null,
} = {}) {
  if (!items.length) {
    await showMessage(title, 'No items to display.');
    return null;
  }

  // Find first non-separator index for initial selection
  let sel = items.findIndex((item) => !item.separator);
  if (sel === -1) return null;

  // Skip separators when navigating
  const nextSel = (current, dir) => {
    let i = (current + dir + items.length) % items.length;
    while (items[i].separator) i = (i + dir + items.length) % items.length;
    return i;
  };

  cursor.hide();
  const exitRawMode = enterRawMode();

  try {
    while (true) {
      const w = Math.min(cols() - 6, 70);

      const messageLines = message
        ? [...message.split('\n').map((l) => S.dim(l)), '']
        : [];

      const itemLines = items.map((item, i) => {
        if (item.separator) return S.dim('   ' + '─'.repeat(Math.min(w - 3, 20)));
        const desc = item.description.slice(0, w - 4);
        return i === sel ? S.selected(`▶  ${desc}`) : S.gray(`   ${desc}`);
      });

      drawBox({ title, lines: [...messageLines, ...itemLines], footer });

      const key = await readKey();

      if (key.ctrl && key.name === 'c') { exitRawMode(); cursor.show(); process.exit(0); }
      if (key.name === 'up'   || key.name === 'k') sel = nextSel(sel, -1);
      if (key.name === 'down' || key.name === 'j') sel = nextSel(sel, 1);
      if (key.name === 'return')                   return items[sel].tag;
      if (key.name === 'escape')                   return null;
    }
  } finally {
    exitRawMode();
    cursor.show();
  }
}

// ---------------------------------------------------------------------------
// showMessage
// ---------------------------------------------------------------------------

/**
 * Show a simple line-input prompt and return the entered string.
 * Returns null if the user submits an empty value.
 *
 * @param {string} prompt  e.g. 'SSH host (user@server.com): '
 * @returns {Promise<string|null>}
 */
export function showPrompt(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim() || null);
    });
  });
}

/**
 * Display a message box. Resolves when the user presses any key.
 *
 * @param {string} title
 * @param {string} message
 * @returns {Promise<void>}
 */
export async function showMessage(title, message) {
  cursor.hide();
  const exitRawMode = enterRawMode();
  try {
    drawBox({ title, lines: message.split('\n'), footer: 'ENTER to continue' });
    const key = await readKey();
    if (key.ctrl && key.name === 'c') { exitRawMode(); cursor.show(); process.exit(0); }
  } finally {
    exitRawMode();
    cursor.show();
  }
}

// ---------------------------------------------------------------------------
// showConfirm
// ---------------------------------------------------------------------------

/**
 * Display a confirmation menu with arrow-key navigation.
 * Returns true if the user selects the confirm option, false otherwise.
 *
 * @param {string} title
 * @param {string} message
 * @param {{ confirmLabel?: string, cancelLabel?: string }} opts
 * @returns {Promise<boolean>}
 */
export async function showConfirm(title, message, {
  confirmLabel = 'Yes',
  cancelLabel  = 'No, go back',
} = {}) {
  const items = [
    { tag: 'cancel',  description: cancelLabel },
    { tag: 'confirm', description: confirmLabel },
  ];
  const choice = await showMenu(title, items, { message });
  return choice === 'confirm';
}

// ---------------------------------------------------------------------------
// showTextbox
// ---------------------------------------------------------------------------

/**
 * Display scrollable text. Navigate with ↑↓ / j k, close with Esc or Enter.
 *
 * @param {string} title
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function showTextbox(title, text) {
  const allLines = text.split('\n');
  let scrollTop  = 0;

  cursor.hide();
  const exitRawMode = enterRawMode();
  try {
    while (true) {
      // Box chrome uses ~10 rows; remainder is content
      const viewH   = Math.max(1, rows() - 10);
      const visible = allLines.slice(scrollTop, scrollTop + viewH);
      while (visible.length < viewH) visible.push(''); // pad so box height stays fixed

      const canScrollUp   = scrollTop > 0;
      const canScrollDown = scrollTop + viewH < allLines.length;
      const scrollHint    = canScrollDown ? ' ▼ more' : (canScrollUp ? ' (end)' : '');

      drawBox({
        title: `${title}${S.dim(scrollHint)}`,
        lines: visible,
        footer: '↑/↓ to scroll  |  ESC to close',
      });

      const key = await readKey();

      if (key.ctrl && key.name === 'c')                              { exitRawMode(); cursor.show(); process.exit(0); }
      if ((key.name === 'up'   || key.name === 'k') && canScrollUp)    scrollTop--;
      if ((key.name === 'down' || key.name === 'j') && canScrollDown)  scrollTop++;
      if (key.name === 'escape' || key.name === 'return')              return;
    }
  } finally {
    exitRawMode();
    cursor.show();
  }
}
