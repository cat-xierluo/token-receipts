import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

export async function readMagpieIcon(): Promise<Buffer | undefined> {
  if (process.platform !== "darwin") return undefined;

  const directories = ["/Applications", join(homedir(), "Applications")];
  const scratch = await mkdtemp(join(tmpdir(), "magpie-icon-"));
  try {
    const png = join(scratch, "icon.png");
    for (const directory of directories) {
      const icon = join(directory, "magpie.app", "Contents", "Resources", "magpie.icns");
      const result = await execa("/usr/bin/sips", [
        "-s", "format", "png", "-z", "128", "128", icon, "--out", png,
      ], { reject: false });
      if (result.exitCode === 0) return await readFile(png);
    }
    return undefined;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
