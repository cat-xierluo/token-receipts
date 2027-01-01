import { parseMagpiePeriod, parseMagpiePort, readMagpiePeriod, renderMagpiePeriod } from "../core/magpie-period.js";

export class MagpiePeriodCommand {
  async execute(period: string, options: { port: string; output: string; breakdown?: boolean }): Promise<void> {
    const parsed = parseMagpiePeriod(period);
    const port = parseMagpiePort(options.port);
    if (options.output !== "console" && options.output !== "json") {
      throw new Error("Magpie period output must be console or json.");
    }
    const report = await readMagpiePeriod(parsed, port, options.breakdown === true);
    process.stdout.write(options.output === "json" ? JSON.stringify(report, null, 2) + "\n" : renderMagpiePeriod(report));
    if (report.status === "partial") process.exitCode = 2;
  }
}
