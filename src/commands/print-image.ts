import chalk from "chalk";
import ora from "ora";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { MiaoMiaoJiRenderer } from "../core/miaomiaoji-renderer.js";

const execFileAsync = promisify(execFile);

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const stamp = (): string => {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

export interface PrintImageOptions {
  file: string;
  output?: string[];
  open?: boolean;
  out?: string;
}

export class PrintImageCommand {
  async execute(options: PrintImageOptions): Promise<void> {
    const file = resolve(options.file);
    const outputs = options.output?.length ? options.output : ["bt"];
    for (const format of outputs) {
      if (format !== "bt" && format !== "html") {
        throw new Error(`Unknown output format "${format}". Use bt or html.`);
      }
    }
    if (!existsSync(file)) {
      throw new Error(`File not found: ${file}`);
    }

    const mime = MIME[extname(file).toLowerCase()];
    if (!mime) {
      throw new Error("Unsupported image type. Use PNG, JPEG, WEBP or GIF.");
    }

    const base64 = readFileSync(file).toString("base64");
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(file)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #fff; }
    .receipt { background: #fff; }
    .receipt img[src] { display: block !important; width: 100%; height: auto; }
  </style>
</head>
<body>
  <div class="receipt" style="width: 384px !important; padding: 0 !important;">
    <img src="data:${mime};base64,${base64}" alt="">
  </div>
</body>
</html>`;

    for (const format of outputs) {
      switch (format) {
        case "bt": {
          const spinner = ora("通过 BLE 发送到喵喵机...").start();
          try {
            await new MiaoMiaoJiRenderer().printHtml(html);
            spinner.succeed("已发送到喵喵机");
          } catch (error) {
            spinner.fail(`打印失败：${(error as Error).message}`);
            throw error;
          }
          break;
        }
        case "html": {
          const dir = options.out
            ? resolve(options.out)
            : join(homedir(), ".token-receipts", "print-image");
          mkdirSync(dir, { recursive: true });
          const out = join(dir, `print-image-${stamp()}.html`);
          writeFileSync(out, html, "utf-8");
          console.log(chalk.green(`  HTML: ${out}`));
          if (options.open && process.platform === "darwin") {
            await execFileAsync("open", [out]);
          }
          break;
        }
      }
    }

  }
}
