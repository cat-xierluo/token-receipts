#!/usr/bin/env node

import { Command, Option } from "commander";
import { GenerateCommand } from "./commands/generate.js";
import { DailyCommand } from "./commands/daily.js";
import { MonthlyCommand } from "./commands/monthly.js";
import { PeriodCommand, type PeriodOptions } from "./commands/period.js";
import { ConfigCommand } from "./commands/config.js";
import { SetupCommand } from "./commands/setup.js";
import { MagpieCommand } from "./commands/magpie.js";
import { PrintImageCommand } from "./commands/print-image.js";

const program = new Command();
let closeBluetoothProcess = false;

program
  .name("token-receipts")
  .description("Generate thermal-style receipts for your Claude Code usage")
  .version("1.0.0");

// Generate command
program
  .command("generate")
  .description("Generate a receipt for a Claude Code session")
  .option("-s, --session <id>", "Specific session ID to generate receipt for")
  .addOption(
    new Option("-o, --output <format...>", "Output format(s): html, console, printer, bt (comma-separated or repeated)")
      .argParser((value: string, prev: string[] | undefined) => {
        const formats = value.split(",").map((s) => s.trim()).filter(Boolean);
        const valid = ["html", "console", "printer", "bt", "livephoto", "video", "gif"];
        for (const f of formats) {
          if (!valid.includes(f)) {
            throw new Error(`Invalid output format "${f}". Valid formats: ${valid.join(", ")}`);
          }
        }
        return [...(prev || []), ...formats];
      }),
  )
  .option("-l, --location <text>", "Override location detection")
  .option(
    "-p, --printer <interface>",
    'Printer: "usb" (auto-detect), "usb:VID:PID", "tcp://host:port", or CUPS name',
  )
  .action(async (options) => {
    const command = new GenerateCommand();
    closeBluetoothProcess = (options.output as string[] | undefined)?.includes("bt") ?? false;
    await command.execute(options);
  });

// Daily command
program
  .command("daily")
  .description("Generate a daily summary receipt for all sessions")
  .option("-d, --date <date>", "Target date (YYYY-MM-DD, 'today', 'yesterday'). Defaults to today")
  .option("-o, --output <formats>", "Output format: html, console (comma-separated)")
  .option("-l, --location <text>", "Override location detection")
  .action(async (options) => {
    const command = new DailyCommand();
    const outputs = options.output
      ? options.output.split(",").map((s: string) => s.trim())
      : ["console"];
    closeBluetoothProcess = outputs.includes("bt");
    await command.execute({ ...options, output: outputs });
  });

// Monthly command
program
  .command("monthly")
  .description("Generate a monthly summary receipt for all sessions")
  .option("-m, --month <month>", "Target month (YYYY-MM, 'this-month', 'last-month'). Defaults to this month")
  .option("-o, --output <formats>", "Output format: html, console, bt (comma-separated)")
  .option("-l, --location <text>", "Override location detection")
  .action(async (options) => {
    const command = new MonthlyCommand();
    const outputs = options.output
      ? options.output.split(",").map((s: string) => s.trim())
      : ["console"];
    closeBluetoothProcess = outputs.includes("bt");
    await command.execute({ ...options, output: outputs });
  });

// Explicit-root period estimate
program.command("period <period>")
  .description("Estimate attributed day/month usage from explicit transcript roots (no default scan)")
  .requiredOption("--time-zone <zone>", "Explicit IANA time zone")
  .option("--root <provider=directory>", "Repeat explicit claude=/absolute/path or codex=/absolute/path", (value: string, previous: string[]) => [...previous, value], [])
  .addOption(new Option("--output <format>", "Write estimate to stdout").choices(["console", "json", "html"]).default("console"))
  .option("--max-entries <n>", "Maximum filesystem entries inspected", "10000")
  .option("--max-files <n>", "Maximum regular JSONL candidates inspected", "1000")
  .option("--max-depth <n>", "Maximum directory depth from each root", "12")
  .option("--max-file-bytes <n>", "Maximum bytes per file", "16777216")
  .option("--max-total-bytes <n>", "Maximum bytes read per scan", "67108864")
  .action(async (period: string, options: PeriodOptions) => { await new PeriodCommand().execute(period, options); });

// Config command
program
  .command("config")
  .description("Manage configuration")
  .option("--show", "Display current configuration")
  .option("--set <key=value>", "Set a configuration value")
  .option("--reset", "Reset configuration to defaults")
  .action(async (options) => {
    const command = new ConfigCommand();
    await command.execute(options);
  });

// Setup command
program
  .command("setup")
  .description("Setup automatic receipt generation via SessionEnd hook")
  .option("--uninstall", "Remove the SessionEnd hook")
  .action(async (options) => {
    const command = new SetupCommand();
    await command.execute(options);
  });

// Magpie bill command
program
  .command("magpie [span]")
  .description("Print a magpie usage bill as a thermal receipt (today | 7d | 30d)")
  .option("-o, --output <formats>", "Output format: html, console, bt (comma-separated)")
  .option("--out <dir>", "Directory for the HTML file")
  .option("--open", "Open the HTML receipt in a browser")
  .action(async (span: string | undefined, options: { output?: string; open?: boolean; out?: string }) => {
    const command = new MagpieCommand();
    const outputs = options.output
      ? options.output.split(",").map((s: string) => s.trim()).filter(Boolean)
      : ["console"];
    closeBluetoothProcess = outputs.includes("bt");
    await command.execute({
      span,
      output: outputs,
      open: options.open,
      out: options.out,
    });
  });

// Print an arbitrary image to the thermal printer
program
  .command("print-image <file>")
  .description("Print a PNG/JPEG image to the MXW01 thermal printer")
  .option("-o, --output <formats>", "Output format: bt, html (comma-separated)")
  .option("--out <dir>", "Directory for the HTML file")
  .option("--open", "Open the HTML in a browser")
  .action(async (file: string, options: { output?: string; open?: boolean; out?: string }) => {
    const command = new PrintImageCommand();
    const outputs = options.output
      ? options.output.split(",").map((s: string) => s.trim()).filter(Boolean)
      : ["bt"];
    closeBluetoothProcess = outputs.length === 0 || outputs.includes("bt");
    await command.execute({
      file,
      output: outputs,
      open: options.open,
      out: options.out,
    });
  });

// Make generate the default command if no command is specified
if (process.argv.length === 2) {
  process.argv.push("generate");
}

void program.parseAsync().then(
  () => {
    if (closeBluetoothProcess) process.stdout.write("", () => process.exit(0));
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
    process.stderr.write(`${message}\n`, () => {
      if (closeBluetoothProcess) process.stdout.write("", () => process.exit(1));
    });
  },
);
