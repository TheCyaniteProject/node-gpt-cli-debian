import stringWidth from "string-width";
import { stripVTControlCharacters } from "node:util";

export function createDisplay(output = process.stdout, env = process.env) {
  const color = output.isTTY && env.NO_COLOR === undefined && env.TERM !== "dumb";
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const accent = text => paint("1;36", text);
  const dim = text => paint("2", text);
  const clean = text => stripVTControlCharacters(String(text)).replace(/[\x00-\x1f\x7f]/g, " ");
  function card(fields, columns = Math.min(74, output.columns || 74)) {
    const width = columns - 2;
    const rows = ["›_ Amnestic CLI", "", ...Object.entries(fields).map(([key, value]) =>
      key.padEnd(11) + clean(value))];
    const boxed = width >= 30;
    const limit = boxed ? width - 2 : columns;
    function truncate(row) {
      if (stringWidth(row) <= limit) return row;
      let text = "";
      for (const { segment } of new Intl.Segmenter().segment(row)) {
        if (stringWidth(text + segment) >= limit) break;
        text += segment;
      }
      return text + "…";
    }
    if (!boxed) return rows.map(truncate).join("\n");
    const lines = rows.map((row, i) => {
      const label = truncate(row);
      const styled = i === 0 ? accent(label) : dim(label.slice(0, 11)) + label.slice(11);
      return dim("│ ") + styled + " ".repeat(width - 2 - stringWidth(label)) + dim(" │");
    });
    return [dim("╭" + "─".repeat(width) + "╮"), ...lines, dim("╰" + "─".repeat(width) + "╯")].join("\n");
  }
  return { card, accent, dim, clean };
}
