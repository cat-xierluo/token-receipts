import chalk from "chalk";
import ora from "ora";
import boxen from "boxen";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  fetchMagpieBill,
  type MagpieBill,
  type MagpieSpan,
} from "../core/magpie-usage.js";
import {
  formatUsd,
  renderMagpieBillHtml,
  renderMagpieBillText,
} from "../core/magpie-bill-renderer.js";
import { MiaoMiaoJiRenderer } from "../core/miaomiaoji-renderer.js";
import { readMagpieIcon } from "../utils/magpie-app-icon.js";

const execFileAsync = promisify(execFile);

const SPANS: MagpieSpan[] = ["today", "7d", "30d"];
const FORMATS = ["console", "html", "bt"];

/** Save each receipt under a new name, even during concurrent same-minute exports. */
function writeUniqueReceipt(directory: string, stem: string, html: string): string {
  for (let sequence = 1; sequence <= 10_000; sequence += 1) {
    const name = sequence === 1 ? `${stem}.html` : `${stem}-${sequence}.html`;
    const path = join(directory, name);
    try {
      writeFileSync(path, html, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Too many receipts with the same timestamp in the output directory.");
}


export interface MagpieOptions {
  span?: string;
  output?: string[];
  open?: boolean;
  out?: string;
}

export class MagpieCommand {
  async execute(options: MagpieOptions): Promise<void> {
    const span = this.normalizeSpan(options.span);
    const outputs = options.output?.length ? options.output : ["console"];
    for (const format of outputs) {
      if (!FORMATS.includes(format)) {
        throw new Error(`Unknown output format "${format}". Use ${FORMATS.join(", ")}.`);
      }
    }

    const spinner = ora(`读取 magpie 用量（${span}）...`).start();
    let bill: MagpieBill;
    try {
      bill = await fetchMagpieBill(span);
    } catch (error) {
      spinner.fail(`读取失败：${(error as Error).message}`);
      throw error;
    }
    spinner.succeed(
      `magpie 用量：${bill.totalCalls.toLocaleString("en-US")} 次请求 · ${formatUsd(bill.totalCostUsd)}`,
    );

    const needsHtml = outputs.some((format) => format === "html" || format === "bt");
    const html = needsHtml ? renderMagpieBillHtml(bill, await readMagpieIcon()) : "";

    for (const format of outputs) {
      switch (format) {
        case "console":
          this.showConsole(bill);
          break;
        case "html":
          await this.saveHtml(
            html,
            span,
            Boolean(options.open),
            options.out,
          );
          break;
        case "bt":
          await this.printThermal(html);
          break;
      }
    }

  }

  private normalizeSpan(span?: string): MagpieSpan {
    if (!span) return "today";
    if (SPANS.includes(span as MagpieSpan)) return span as MagpieSpan;
    throw new Error(`Unknown span "${span}". Use today, 7d or 30d.`);
  }

  private showConsole(bill: MagpieBill): void {
    console.log(
      boxen(renderMagpieBillText(bill), {
        padding: 1,
        margin: 1,
        borderStyle: "round",
        borderColor: "cyan",
      }),
    );
  }

  private async saveHtml(
    html: string,
    span: MagpieSpan,
    open: boolean,
    outDir?: string,
  ): Promise<void> {
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const stem = `magpie-bill-${span}-${stamp}`;

    const projectDir = outDir
      ? resolve(outDir)
      : join(homedir(), ".token-receipts", "magpie");
    mkdirSync(projectDir, { recursive: true });
    const projectPath = writeUniqueReceipt(projectDir, stem, html);

    let savedPath = projectPath;
    const downloads = join(homedir(), "Downloads");
    if (!outDir && existsSync(downloads)) {
      try {
        savedPath = writeUniqueReceipt(downloads, basename(projectPath, ".html"), html);
      } catch (error) {
        console.warn(chalk.yellow(`  Downloads copy failed (primary receipt retained): ${(error as Error).message}`));
      }
    }

    console.log(chalk.green(`  HTML: ${projectPath}`));
    if (savedPath !== projectPath) {
      console.log(chalk.green(`  Downloads copy: ${savedPath}`));
    }
    if (open) {
      if (process.platform === "darwin") {
        await execFileAsync("open", [savedPath]);
      } else {
        console.log(chalk.cyan("  Open the HTML file to view it."));
      }
    }
  }

  private async printThermal(html: string): Promise<void> {
    const spinner = ora("通过 BLE 发送到喵喵机...").start();
    try {
      await new MiaoMiaoJiRenderer().printHtml(html);
      spinner.succeed("已发送到喵喵机");
    } catch (error) {
      spinner.fail(`打印失败：${(error as Error).message}`);
      throw error;
    }
  }
}
