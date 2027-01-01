import { writeFile } from "node:fs/promises";
import { parseMagpiePeriod, parseMagpiePort, readMagpiePeriod, renderMagpiePeriod } from "../core/magpie-period.js";
import { renderMagpiePeriodHtml } from "../core/magpie-period-html.js";

export class MagpiePeriodCommand {
  async execute(period: string, options: { port: string; output: string; breakdown?: boolean; out?: string }): Promise<void> {
    const parsed = parseMagpiePeriod(period);
    const port = parseMagpiePort(options.port);
    if (!["console", "json", "html"].includes(options.output)) {
      throw new Error("Magpie period output must be console, json or html.");
    }
    if (options.out !== undefined &&
        (options.output !== "html" || options.out.trim() !== options.out || !/\.html$/i.test(options.out) ||
         options.out.includes("\0"))) {
      throw new Error("Use --out with --output html and an explicit .html file path.");
    }
    const report = await readMagpiePeriod(parsed, port, options.breakdown === true);
    const output = options.output === "json" ? JSON.stringify(report, null, 2) + "\n" :
      options.output === "html" ? renderMagpiePeriodHtml(report) : renderMagpiePeriod(report);
    if (options.out === undefined) {
      process.stdout.write(output);
    } else {
      try {
        // Exclusive create: never truncate an existing file or follow an
        // existing symlink at the destination. No parent directories created.
        await writeFile(options.out, output, { encoding: "utf8", flag: "wx", mode: 0o600 });
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
          throw new Error("HTML output already exists; no file was replaced.");
        }
        throw new Error("Could not save complete HTML. A newly created file may be incomplete.");
      }
    }
    if (report.status === "partial") process.exitCode = 2;
  }
}
