import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openScreen, useScreen, wrapLine } from "../src/repl/screen.js";

test("only interactive human output takes over the screen", () => {
  const tty = { isTTY: true };
  const opts = { altScreen: true };
  const env = { TERM: "xterm" };
  assert.ok(useScreen(opts, "human", tty, tty, env));
  assert.ok(!useScreen(opts, "human", {}, tty, env));
  assert.ok(!useScreen(opts, "human", tty, {}, env));
  assert.ok(!useScreen(opts, "human", tty, tty, { TERM: "dumb" }));
  assert.ok(!useScreen({ altScreen: false }, "human", tty, tty, env));
  for (const mode of ["raw", "json", "jsonl"]) assert.ok(!useScreen(opts, mode, tty, tty, env));
});

test("wrapping respects terminal cells and grapheme boundaries", () => {
  assert.deepEqual(wrapLine("ab界c", 3), ["ab", "界c"]);
  assert.deepEqual(wrapLine("a👩‍💻e\u0301", 3), ["a👩‍💻", "e\u0301"]);
  assert.deepEqual(wrapLine("", 3), [""]);
});

function terminal(t) {
  const input = new PassThrough();
  input.setRawMode = enabled => { input.isRaw = enabled; };
  const output = new PassThrough();
  output.rows = 12;
  output.columns = 50;
  let data = "";
  output.on("data", chunk => { data += chunk; });
  const screen = openScreen({
    input, output,
    status: () => ({ model: "lms:local", tools: "ask", directory: "/project" }),
    complete: line => [["/status"], line],
  });
  t.after(screen.close);
  return { input, output, screen, read: () => data };
}

test("screen redraws on resize, scrolls, filters terminal controls and restores raw mode", async t => {
  const { screen, input, output, read } = terminal(t);
  assert.equal(input.isRaw, true);
  assert.match(read(), /\x1b\[\?1049h/);
  const answer = screen.ask("› ");
  for (let i = 0; i < 20; i++) screen.console.log("line " + i);
  screen.write("\x1b[2Jend of stream\n");
  await delay(35);
  assert.match(read(), /end of stream/);
  assert.equal(read().split("\x1b[2J").length, 2);
  input.write("\x1b[5~");
  await delay(35);
  assert.match(read(), /Scrolled up/);
  output.columns = 18;
  output.emit("resize");
  await delay(35);
  assert.match(read(), /Resize terminal/);
  output.columns = 60;
  output.emit("resize");
  input.write("/sta\t");
  await delay(35);
  input.write("\r");
  assert.equal(await answer, "/status");
  screen.close();
  assert.equal(input.isRaw, false);
  assert.ok(read().endsWith("\x1b[?25h\x1b[?1049l"));
});

test("bracketed paste stays in one draft and Escape dismisses an approval", async t => {
  const { screen, input } = terminal(t);
  const answer = screen.ask("› ");
  input.write("\x1b[200~one\rtwo\x1b[201~\r");
  assert.equal(await answer, "one\ntwo");
  const controller = new AbortController();
  screen.setCancel(() => controller.abort());
  const approval = screen.ask("Allow write? [y/n]", { signal: controller.signal });
  input.write("\x1b[200~y\r\x1b[201~");
  input.emit("keypress", "\x1b", { name: "escape" });
  await assert.rejects(approval, { name: "AbortError" });
  screen.setCancel(null);
  const next = screen.ask("› ");
  input.write("/exit\r");
  assert.equal(await next, "/exit");
});

test("login selector supports arrows, Enter, number shortcuts and cancellation", async t => {
  const { screen, input } = terminal(t);
  const choose = () => screen.select("Sign in to OpenAI", ["Browser", "Code"]);
  const code = choose();
  input.write("\x1b[B\r");
  assert.equal(await code, "Code");
  const browser = choose();
  input.write("1");
  assert.equal(await browser, "Browser");
  const cancel = choose();
  input.emit("keypress", "\x1b", { name: "escape" });
  assert.equal(await cancel, null);
});

test("picker filters by typing and permits choosing results beyond the viewport", async t => {
  const { input, screen } = terminal(t);
  const picked = screen.select("Model", Array.from({ length: 20 }, (_, i) => "model-" + i), true);
  input.write("19\r");
  assert.equal(await picked, "model-19");
});

test("Shift+Enter inserts a newline and double Escape opens prompt editing", async t => {
  const { input, screen } = terminal(t);
  const draft = screen.ask("› ");
  input.write("one\x1b[13;2utwo\r");
  assert.equal(await draft, "one\ntwo");
  const edit = screen.ask("› ");
  for (let i = 0; i < 2; i++) input.emit("keypress", "\x1b", { name: "escape" });
  assert.equal(await edit, "/edit");
  const edited = screen.ask("New message: ", { initial: "previous" });
  input.write("!\r");
  assert.equal(await edited, "previous!");
});

test("the status card scrolls with chat and returns after clear", async t => {
  const { screen, input, output, read } = terminal(t);
  output.rows = 16;
  output.columns = 120;
  const answer = screen.ask("› ");
  let cursor = 0;
  async function changes() {
    await delay(40);
    const frame = read().slice(cursor);
    cursor += frame.length;
    return frame;
  }
  assert.match(await changes(), /╭─{117}╮.*›_ Amnestic CLI.*directory  \/project/s);
  output.columns = 96;
  output.emit("resize");
  assert.match(await changes(), /╭─{93}╮/);
  for (let i = 0; i < 6; i++) screen.console.log("message " + i);
  const partial = await changes();
  assert.match(partial, /╰.*╯.*message 5/s);
  assert.doesNotMatch(partial, /›_ Amnestic CLI/);
  for (let i = 6; i < 14; i++) screen.console.log("message " + i);
  assert.match(await changes(), /›_ Amnestic CLI - \/project.*?─{95}.*message 13/s);
  input.write("\x1b[5~");
  assert.match(await changes(), /╭.*›_ Amnestic CLI/s);
  input.write("\x1b[6~");
  assert.match(await changes(), /›_ Amnestic CLI - \/project/);
  screen.console.clear();
  assert.match(await changes(), /╭.*›_ Amnestic CLI.*╰/s);
  input.write("/exit\r");
  await answer;
});
