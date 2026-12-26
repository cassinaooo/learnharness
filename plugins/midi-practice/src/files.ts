import fs from "node:fs/promises";
import path from "node:path";
import { confine, displayPath, type ProjectPaths } from "./paths.ts";

const READ_LIMIT_BYTES = 256 * 1024;
const LIST_LIMIT = 2000;
const SKIP_DIRS = new Set(["node_modules", ".git"]);

export async function readFileTool(paths: ProjectPaths, input: { path: string; offset?: number; limit?: number }): Promise<string> {
  const target = confine(paths, input.path);
  const stat = await fs.stat(target);
  if (stat.isDirectory()) throw new Error(`${input.path} is a directory; use file_list`);
  const text = await fs.readFile(target, "utf8");
  const lines = text.split("\n");
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = input.limit === undefined ? lines.length : Math.max(0, Math.floor(input.limit));
  let body = lines.slice(offset, offset + limit).join("\n");
  let truncated = false;
  if (Buffer.byteLength(body) > READ_LIMIT_BYTES) {
    body = Buffer.from(body).subarray(0, READ_LIMIT_BYTES).toString("utf8");
    truncated = true;
  }
  const shown = Math.min(limit, Math.max(0, lines.length - offset));
  const header = `${displayPath(paths, target)} — lines ${offset + 1}-${offset + shown} of ${lines.length}${truncated ? ` (truncated at ${READ_LIMIT_BYTES} bytes; use offset/limit)` : ""}`;
  return `${header}\n${body}`;
}

async function atomicWrite(target: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, content, "utf8");
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export async function writeFileTool(paths: ProjectPaths, input: { path: string; content: string }): Promise<string> {
  const target = confine(paths, input.path, { write: true });
  let existed = true;
  try { if ((await fs.stat(target)).isDirectory()) throw new Error(`${input.path} is a directory`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") existed = false; else throw error; }
  await atomicWrite(target, input.content);
  return `${existed ? "Overwrote" : "Created"} ${displayPath(paths, target)} (${Buffer.byteLength(input.content)} bytes)`;
}

export async function editFileTool(paths: ProjectPaths, input: { path: string; old: string; new: string; replaceAll?: boolean }): Promise<string> {
  const target = confine(paths, input.path, { write: true });
  if (!input.old) throw new Error("old must be a nonempty string");
  const text = await fs.readFile(target, "utf8");
  const count = text.split(input.old).length - 1;
  if (count === 0) throw new Error(`old text not found in ${input.path}`);
  if (count > 1 && !input.replaceAll) throw new Error(`old text occurs ${count} times in ${input.path}; add context or set replaceAll`);
  const next = input.replaceAll ? text.split(input.old).join(input.new) : text.replace(input.old, () => input.new);
  await atomicWrite(target, next);
  return `Edited ${displayPath(paths, target)} (${input.replaceAll ? count : 1} replacement${(input.replaceAll ? count : 1) === 1 ? "" : "s"})`;
}

export async function listFilesTool(paths: ProjectPaths, input: { path?: string; recursive?: boolean }): Promise<string> {
  const start = confine(paths, input.path ?? ".");
  const out: string[] = [];
  let truncated = false;
  async function visit(dir: string): Promise<void> {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= LIST_LIMIT) { truncated = true; return; }
      const full = path.join(dir, entry.name);
      const rel = displayPath(paths, full);
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        if (input.recursive && !SKIP_DIRS.has(entry.name)) await visit(full);
      } else if (entry.isSymbolicLink()) out.push(`${rel}@`);
      else out.push(rel);
    }
  }
  await visit(start);
  if (!out.length) return `${displayPath(paths, start)}/ is empty`;
  return out.join("\n") + (truncated ? `\n… truncated at ${LIST_LIMIT} entries` : "");
}
