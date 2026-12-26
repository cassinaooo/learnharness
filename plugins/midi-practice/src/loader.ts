import { init, parse } from "es-module-lexer/js";

/** Load lib/ modules in the page: fetch source through the backend, rewrite
 * relative imports to blob URLs (recursively), then import(). Every load reads
 * the current files from disk; nothing is cached across loads. */
export type ReadSource = (path: string) => Promise<string>;

/** Join a relative specifier onto the importing module's lib/ path (posix). */
export function resolveSpecifier(from: string, specifier: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) throw new Error(`Import "${specifier}" in lib/${from} leaves lib/`);
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

const PASSTHROUGH = /^(https?:|data:|blob:)/;

export function classifySpecifier(specifier: string): "relative" | "url" | "bare" {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return "relative";
  if (PASSTHROUGH.test(specifier)) return "url";
  return "bare";
}

/** Rewrite relative import specifiers of `source` using `urlFor(resolvedPath)`. */
export async function rewriteImports(source: string, from: string, urlFor: (path: string) => Promise<string>): Promise<string> {
  await init();
  const [imports] = parse(source, `lib/${from}`);
  let out = "";
  let last = 0;
  for (const entry of imports) {
    if (entry.type === "import-meta") continue;
    const specifier = entry.specifier;
    if (specifier === undefined) continue; // non-literal dynamic import: left as is
    const kind = classifySpecifier(specifier);
    if (kind === "url") continue;
    if (kind === "bare") throw new Error(`Bare import "${specifier}" in lib/${from} is not supported; use ./relative.js or an https:// URL`);
    const url = await urlFor(resolveSpecifier(from, specifier));
    // Static specifiers exclude quotes; literal dynamic ones include them.
    const original = source.slice(entry.start, entry.end);
    const quoted = original.startsWith("\"") || original.startsWith("'") || original.startsWith("`");
    out += source.slice(last, entry.start) + (quoted ? JSON.stringify(url) : url);
    last = entry.end;
  }
  return out + source.slice(last);
}

export class LibLoader {
  private urls: string[] = [];
  constructor(private readonly read: ReadSource) {}

  /** Import lib/<path> with fresh sources; returns the module namespace. */
  async load(path: string): Promise<Record<string, unknown>> {
    const built = new Map<string, Promise<string>>();
    const visiting = new Set<string>();
    const urlFor = (target: string): Promise<string> => {
      if (visiting.has(target)) return Promise.reject(new Error(`Import cycle through lib/${target}`));
      let promise = built.get(target);
      if (!promise) {
        visiting.add(target);
        promise = (async () => {
          try {
            const source = await this.read(target);
            const rewritten = await rewriteImports(source, target, urlFor);
            const url = URL.createObjectURL(new Blob([rewritten + `\n//# sourceURL=lib/${target}`], { type: "text/javascript" }));
            this.urls.push(url);
            return url;
          } finally { visiting.delete(target); }
        })();
        built.set(target, promise);
      }
      return promise;
    };
    const url = await urlFor(path.replace(/^\.?\/?lib\//, ""));
    return await import(/* @vite-ignore */ /* webpackIgnore: true */ url) as Record<string, unknown>;
  }

  dispose(): void {
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls = [];
  }
}
