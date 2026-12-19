import readline from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { format, stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { askQuestion } from "./ask.js";
import { commands } from "./commands.js";
import { createDisplay } from "./display.js";

// Keep each multi-line paste in one readline history entry across Node versions.
const lineBreak = "\u2028";
const segments = new Intl.Segmenter();
const clean = value => stripVTControlCharacters(String(value))
  .replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
const widthOf = text => /^[ -~]*$/.test(text) ? text.length : stringWidth(text);

export function wrapLine(text, width) {
  if (/^[ -~]*$/.test(text)) {
    const lines = [];
    for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
    return lines.length ? lines : [""];
  }
  const lines = [""];
  let used = 0;
  for (const { segment } of segments.segment(text)) {
    const size = widthOf(segment);
    if (used + size > width) {
      lines.push("");
      used = 0;
    }
    lines[lines.length - 1] += segment;
    used += size;
  }
  return lines;
}

export function useScreen(options, mode, input = process.stdin, output = process.stdout, env = process.env) {
  return Boolean(options.altScreen && !options.quiet && mode === "human" &&
    input.isTTY && output.isTTY && env.TERM !== "dumb");
}

// Readline owns editing and history. Only the renderer writes to the terminal.
export function openScreen({ status, complete, input = process.stdin, output = process.stdout }) {
  const ui = createDisplay(output);
  status(); // Validate the selected model before entering raw mode.
  const wasRaw = Boolean(input.isRaw);
  const transcript = [];
  let menu, notice = "";
  let suggestion = 0, dismissed = false, lastEscape = 0;
  function suggestions() {
    if (question !== "›" || dismissed || editor.cursor !== editor.line.length) return [];
    if (!/^\/\S*$/.test(editor.line) && !/(?:^|\s)@\S*$/.test(editor.line)) return [];
    const hits = complete(editor.line)[0];
    if (!editor.line.startsWith("/")) return hits;
    return hits.filter(hit => hit.startsWith(editor.line)).sort((a, b) =>
      Number(b === editor.line) - Number(a === editor.line));
  }
  function replaceDraft(text) {
    editor.line = text.replace(/\r?\n/g, lineBreak);
    editor.cursor = editor.line.length;
    suggestion = 0;
    schedule();
  }
  let paste = null;
  const headerRows = 2;
  let pending = "", offset = 0, page = 1, question = null, cancel;
  let closed = false, scheduled, previous = [], activity = 0;
  const sink = new Writable({ write(_chunk, _encoding, done) { schedule(); done(); } });
  const editor = readline.createInterface({
    input: new PassThrough(), output: sink, terminal: true, completer: complete,
  });

  function write(chunk) {
    const parts = (pending + String(chunk)).split("\n");
    pending = parts.pop();
    for (const part of parts) {
      const text = clean(part);
      transcript.push({ text });
      if (offset) offset += wrapLine(text, Math.max(2, (output.columns || 80) - 1)).length;
    }
    if (transcript.length > 5000) transcript.splice(0, transcript.length - 5000);
    schedule();
  }
  const log = (...args) => write(format(...args) + "\n");
  function clear() {
    transcript.length = 0;
    pending = "";
    offset = 0;
    schedule();
  }

  function schedule() {
    if (closed || scheduled) return;
    scheduled = setTimeout(render, 16);
  }

  function render() {
    scheduled = undefined;
    if (closed) return;
    const width = Math.max(1, (output.columns || 80) - 1);
    const height = output.rows || 24;
    const at = (row, col = 1) => `\x1b[${row};${col}H`;
    if (height < 7 || width < 20) {
      previous = [];
      output.write("\x1b[?25l\x1b[H\x1b[2J" + "Resize terminal".slice(0, width));
      return;
    }
    const clip = text => wrapLine(ui.clean(text), width)[0];
    const { model, tools, directory, session, usage, context, card } = status(question === "›" ? editor.line : "");
    const divider = ui.dim("─".repeat(width));
    const promptWidth = width - 3;
    const line = editor.line || "";
    const wrapDraft = text => clean(text).split(lineBreak).flatMap(part => wrapLine(part, promptWidth));
    const before = wrapDraft(line.slice(0, editor.cursor));
    const draft = editor.cursor === line.length ? before : wrapDraft(line);
    let cursorRow = before.length - 1;
    let cursorCol = widthOf(before.at(-1));
    if (cursorCol === promptWidth) {
      cursorRow++;
      cursorCol = 0;
      if (cursorRow === draft.length) draft.push("");
    }
    const start = Math.max(0, cursorRow - Math.min(4, height - 7));
    const visible = draft.slice(start, start + Math.min(5, height - 6));
    const composer = visible.map((part, i) => (i || start ? "   " : ui.accent(" › ")) + part);
    let hint = " /help commands   Tab complete   PgUp/PgDn scroll   Ctrl+D exit";
    if (!question) {
      composer[0] = ui.accent(" " + "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[activity % 10]) + " Working…";
      hint = cancel ? " Esc cancel   PgUp/PgDn scroll" : " PgUp/PgDn scroll";
    } else if (question !== "›") {
      hint = " " + question;
    } else if (line.startsWith("/")) {
      const [matches] = complete(line);
      if (matches.length) hint = " " + matches.join("   ");
    } else if (!line) {
      composer[0] += ui.dim(wrapLine("Ask Amnestic or type / for commands", promptWidth)[0]);
    }

    page = height - 3 - composer.length;
    // Cache wrapped lines until the terminal changes width.
    const body = [];
    let skip = offset;
    function append(text) {
      if (skip > 0) { skip--; return; }
      body.push(text);
    }
    if (pending) {
      const rows = wrapLine(clean(pending), width);
      for (let i = rows.length - 1; i >= 0 && body.length < page; i--) append(rows[i]);
    }
    for (let i = transcript.length - 1; i >= 0 && body.length < page; i--) {
      const entry = transcript[i];
      if (entry.width !== width) {
        entry.rows = wrapLine(entry.text, width);
        entry.width = width;
      }
      for (let j = entry.rows.length - 1; j >= 0 && body.length < page; j--) append(entry.rows[j]);
    }
    // Treat the live card as the oldest rows, outside the clearable transcript.
    const compact = body.length === page || menu || notice;
    if (!compact) {
      const fields = card?.() ?? { model, directory, session: session || "unsaved", tools };
      const rows = ui.card(fields, width).split("\n");
      for (let i = rows.length - 1; i >= 0 && body.length < page; i--) append(rows[i]);
    }
    if (!notice && offset && body.length < page) {
      offset = Math.max(0, offset - skip - page + body.length);
      return render();
    }
    body.reverse();
    while (body.length < page) body.push("");
    if (offset) hint = " ↑ Scrolled up " + offset + " lines   PgDn to return";
    const available = page - headerRows;
    const matches = suggestions();
    if (menu || matches.length) {
      const choices = menu ? menu.choices : matches;
      const index = menu ? menu.index : suggestion;
      const count = Math.min(available, menu ? available : 7, Math.max(1, choices.length));
      const first = Math.max(0, Math.min(index - Math.floor(count / 2), choices.length - count));
      const list = choices.slice(first, first + count).map((label, i) => {
        const n = i + first;
        const description = !menu && commands[label.slice(1)];
        const prefix = menu && !menu.search ? (n + 1) + "  " : "";
        const row = clip((n === index ? " › " : "   ") + prefix +
          (description ? label.padEnd(15) + description : label));
        return n === index ? ui.accent(row) : row;
      });
      if (menu) {
        body.fill("");
        composer[0] = ui.accent(clip(" " + menu.title + (menu.search ? "  › " + menu.query : "")));
      }
      if (!list.length) list.push(" No matches");
      body.splice(menu ? headerRows : page - count, count, ...list);
      hint = " ↑↓ choose   " + (menu?.search ? "Type to filter   " : "") + "Enter select   Esc cancel";
    } else if (notice) {
      const details = notice.split("\n").flatMap(line => wrapLine(line, width));
      const start = Math.max(0, details.length - available - offset);
      body.fill("");
      body.splice(headerRows, Math.min(available, details.length), ...details.slice(start, start + available));
    }
    const info = " " + model + "  ·  tools " + tools;
    const quota = usage ? "  ·  " + usage : "";
    const metrics = quota + (context ? "  ·  " + context : "");
    const footer = clip(widthOf(info + metrics) <= width ? info + metrics :
      widthOf(" " + model + metrics) <= width ? " " + model + metrics : metrics.trimStart().replace(/^· */, " ") + "  · " + info);
    if (compact) {
      const title = "›_ Amnestic CLI";
      body[0] = ui.accent(title) + ui.dim(wrapLine(ui.clean(" - " + directory), width - title.length)[0]);
      body[1] = divider;
    }
    const rows = [...body.map(text => text.startsWith("› ") ? ui.accent(text) : text),
      divider, ...composer, ui.dim(clip(hint)), ui.dim(footer)];
    let frame = "\x1b[?25l";
    rows.forEach((row, i) => {
      if (previous[i] !== row) frame += at(i + 1) + "\x1b[2K" + row;
    });
    previous = rows;
    if (question) frame += at(page + 2 + cursorRow - start, 4 + cursorCol) + "\x1b[?25h";
    output.write(frame);
  }

  async function ask(prompt, options) {
    question = ui.clean(prompt).trim();
    dismissed = false;
    suggestion = 0;
    offset = 0;
    if (question !== "›") log(prompt);
    schedule();
    try {
      const response = askQuestion(editor, "", options);
      if (options?.initial) replaceDraft(options.initial);
      const answer = (await response).replaceAll(lineBreak, "\n");
      if (answer.trim()) log("› " + answer);
      return answer;
    } finally {
      question = null;
      schedule();
    }
  }

  function select(title, choices, search = false) {
    offset = 0;
    return new Promise(resolve => {
      menu = { title, choices, all: choices, query: "", search, index: 0, resolve };
      schedule();
    });
  }

  function onKey(str, key = {}) {
    if (key.name === "paste-start") {
      paste = "";
      return;
    }
    if (paste !== null) {
      if (key.name !== "paste-end") {
        paste += key.sequence ?? str ?? "";
        return;
      }
      // Insert a whole paste without treating embedded newlines as Enter.
      if (question === "›") {
        const text = clean(paste.replace(/\r\n?|\n/g, lineBreak));
        editor.line = editor.line.slice(0, editor.cursor) + text + editor.line.slice(editor.cursor);
        editor.cursor += text.length;
      }
      paste = null;
    } else if (menu) {
      if (["up", "down", "tab"].includes(key.name)) {
        const count = menu.choices.length;
        if (count) menu.index = (menu.index + (key.name === "up" ? -1 : 1) + count) % count;
      } else if (key.name === "escape" || (key.ctrl && key.name === "c")) {
        menu.resolve(null);
        menu = null;
      } else if (menu.search && (key.name === "backspace" || (str && !key.ctrl && !key.meta && str >= " "))) {
        menu.query = key.name === "backspace" ? menu.query.slice(0, -1) : menu.query + str;
        menu.choices = menu.all.filter(item => item.toLowerCase().includes(menu.query.toLowerCase()));
        menu.index = 0;
      } else if (menu.choices.length && (["return", "enter"].includes(key.name) || menu.choices[Number(str) - 1])) {
        menu.resolve(menu.choices[Number(str) - 1] || menu.choices[menu.index]);
        menu = null;
      }
    } else if (key.name === "pageup" || key.name === "pagedown") {
      const step = Math.max(1, page - headerRows);
      offset = Math.max(0, offset + (key.name === "pageup" ? step : -step));
    } else if (key.ctrl && key.name === "c") {
      if (cancel) cancel();
      else if (editor.line) {
        editor.line = "";
        editor.cursor = 0;
      }
      else process.exit(130);
    } else if (key.ctrl && key.name === "d" && !editor.line) {
      process.exit(0);
    } else if (key.name === "escape" && cancel) {
      cancel();
    } else if (question && !(key.ctrl && key.name === "z")) {
      offset = 0;
      const items = suggestions();
      const enter = key.name === "return" || key.name === "enter";
      if (key.name === "escape") {
        if (question === "›" && Date.now() - lastEscape < 1000) {
          replaceDraft("/edit");
          editor.write("\r", { name: "return" });
          lastEscape = 0;
        } else {
          lastEscape = Date.now();
          dismissed = true;
        }
      } else if (question === "›" && (key.sequence === "\x1b[13;2u" || key.sequence === "\n" ||
        (enter && (key.shift || key.meta)))) {
        const cursor = editor.cursor;
        replaceDraft(editor.line.slice(0, cursor) + lineBreak + editor.line.slice(cursor));
        editor.cursor = cursor + 1;
      } else if (items.length && ["up", "down"].includes(key.name)) {
        suggestion = (suggestion + (key.name === "up" ? -1 : 1) + items.length) % items.length;
      } else if (items.length && (key.name === "tab" || (enter && items[suggestion] !== editor.line))) {
        const [_, fragment] = complete(editor.line);
        const hit = items[suggestion];
        const isFile = hit.startsWith("@");
        replaceDraft(editor.line.slice(0, editor.line.length - fragment.length) + hit + (isFile ? " " : ""));
        if (enter && !isFile) editor.write("\r", { name: "return" });
      } else {
        lastEscape = 0;
        suggestion = 0;
        dismissed = false;
        editor.write(str, key);
      }
    }
    schedule();
  }

  function resize() { previous = []; schedule(); }
  function onEnd() { process.exit(0); }
  const signals = { SIGINT: () => process.exit(130), SIGTERM: () => process.exit(143), SIGHUP: () => process.exit(129) };
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(scheduled);
    clearInterval(tick);
    input.off("keypress", onKey);
    input.off("end", onEnd);
    output.off("resize", resize);
    process.off("exit", close);
    for (const [signal, handler] of Object.entries(signals)) process.off(signal, handler);
    editor.close();
    output.write("\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l");
    input.setRawMode(wasRaw);
    input.pause();
  }

  const tick = setInterval(() => {
    if (!question && !menu) { activity++; schedule(); }
  }, 100);
  process.once("exit", close);
  for (const [signal, handler] of Object.entries(signals)) process.once(signal, handler);
  output.on("resize", resize);
  readline.emitKeypressEvents(input);
  input.on("keypress", onKey);
  input.once("end", onEnd);
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?1049h\x1b[?2004h\x1b[2J\x1b[H");
  schedule();
  return { ask, close, write, select, redraw: schedule,
    notice(text) { notice = clean(text); offset = 0; schedule(); },
    console: { log, error: log, clear },
    setCancel(handler) { cancel = handler; schedule(); } };
}
