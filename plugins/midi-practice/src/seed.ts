import fs from "node:fs/promises";
import path from "node:path";

/** Copy each shipped seed module into <project>/lib/ only when that file is absent.
 * Never overwrites: lib/ belongs to the learner/agent once it exists. */
export async function seedLibrary(seedDir: string, lib: string): Promise<string[]> {
  let names: string[];
  try { names = (await fs.readdir(seedDir)).filter((name) => name.endsWith(".js")).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  await fs.mkdir(lib, { recursive: true });
  const created: string[] = [];
  for (const name of names) {
    try {
      await fs.copyFile(path.join(seedDir, name), path.join(lib, name), fs.constants.COPYFILE_EXCL);
      created.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return created;
}
