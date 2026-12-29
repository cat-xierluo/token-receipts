/**
 * Parse one complete CSV record (including quoted newlines and doubled quotes).
 * Reject malformed quoting rather than silently changing field values.
 */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let state: "start" | "unquoted" | "quoted" | "closed" = "start";

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (state === "quoted") {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          state = "closed";
        }
      } else {
        current += char;
      }
    } else if (char === ",") {
      cells.push(current);
      current = "";
      state = "start";
    } else if (char === '"' && state === "start") {
      state = "quoted";
    } else if (state === "closed" || char === '"' || char === "\r" || char === "\n") {
      throw new Error("Invalid CSV quoting");
    } else {
      current += char;
      state = "unquoted";
    }
  }

  if (state === "quoted") throw new Error("Unclosed CSV field");
  cells.push(current);
  return cells;
}
