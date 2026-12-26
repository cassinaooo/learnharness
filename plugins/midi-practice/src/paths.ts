import fs from "node:fs";
import path from "node:path";

/** Where the agent works. `learn <folder>` runs the app with LH_DATA_DIR =
 * `<folder>/.learnharness`, so the project folder is the data directory's parent.
 * `dataDir` is the app's own learning data: readable, never writable by tools. */
export interface ProjectPaths {
  root: string;
  dataDir: string;
  lib: string;
}

export function projectPaths(learningDirectory: string): ProjectPaths {
  const dataDir = path.resolve(learningDirectory);
  const root = path.dirname(dataDir);
  return { root, dataDir, lib: path.join(root, "lib") };
}

/** Realpath of the deepest existing ancestor joined with the not-yet-existing
 * remainder, so symlinks anywhere along an existing prefix are resolved. */
function realpathLoose(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest.reverse());
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export class PathError extends Error {}

/** Resolve a tool path relative to `base` and refuse anything outside it
 * (after symlink resolution). With `write`, also refuse the app data directory. */
export function confine(paths: ProjectPaths, input: string, options: { write?: boolean; base?: string } = {}): string {
  if (typeof input !== "string") throw new PathError("path must be a string");
  const base = options.base ?? paths.root;
  const resolved = path.resolve(base, input);
  const real = realpathLoose(resolved);
  const realBase = realpathLoose(base);
  if (!inside(real, realBase)) throw new PathError(`Path is outside ${path.relative(paths.root, base) || "the project folder"}: ${input}`);
  if (options.write && inside(real, realpathLoose(paths.dataDir))) {
    throw new PathError(`Refusing to write inside the app data directory (${path.relative(paths.root, paths.dataDir)}/): ${input}`);
  }
  return resolved;
}

export function displayPath(paths: ProjectPaths, absolute: string): string {
  return path.relative(paths.root, absolute) || ".";
}
