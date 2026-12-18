import { stripVTControlCharacters } from "node:util";

export function createDisplay(output = process.stdout, env = process.env) {
  const color = output.isTTY && env.NO_COLOR === undefined && env.TERM !== "dumb";
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const accent = text => paint("1;36", text);
  const dim = text => paint("2", text);
  const clean = text => stripVTControlCharacters(String(text)).replace(/[\x00-\x1f\x7f]/g, " ");
  function card(fields) {
    const width = Math.min(72, (output.columns || 74) - 2);
    const rows = ["›_ Amnestic CLI", "", ...Object.entries(fields).map(([key, value]) =>
      key.padEnd(11) + clean(value))];
    if (width < 30) return rows.join("\n");
    const lines = rows.map((row, i) => {
      const label = row.length > width - 2 ? row.slice(0, width - 3) + "…" : row;
      const styled = i === 0 ? accent(label) : dim(label.slice(0, 11)) + label.slice(11);
      return dim("│ ") + styled + " ".repeat(width - 2 - label.length) + dim(" │");
    });
    return [dim("╭" + "─".repeat(width) + "╮"), ...lines, dim("╰" + "─".repeat(width) + "╯")].join("\n");
  }
  return { card, accent, dim, clean };
}
