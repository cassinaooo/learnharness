/**
 * The `learn` project registry: ~/.learnharness/projects.json (LH_HOME
 * relocates the home for tests). One record per project folder. Shared by
 * the `bin/learn.mjs` launcher (imported directly by Node's type stripping,
 * so: node builtins only, erasable TypeScript only) and the server's
 * /api/projects route.
 *
 * The file is a hint, not truth: a crashed launcher leaves its record
 * claiming a pid/port, so "running" is always probed live (isRunning).
 * Writes are whole-file temp+rename; launchers and servers write rarely
 * (start/stop), so last-writer-wins on a race is acceptable.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { TAILNET_PROJECT_PORTS } from "./tailnet.ts";

export interface ProjectRecord {
	/** Absolute, realpath'd project folder — the record's key. */
	path: string;
	/** `<path>/.learnharness` — LH_DATA_DIR for this project's server. */
	dataDir: string;
	/** The launcher process (owns the server; SIGTERM it to stop). */
	pid: number | null;
	/** The `next start` child, in case the launcher died without it. */
	serverPid: number | null;
	port: number | null;
	url: string | null;
	/** svc:learn slot (src/store/tailnet.ts) — assigned once, kept across
	 *  stops so the tailnet URL stays bookmarkable, until reclaimed by a
	 *  new project when all slots are taken. */
	tailnetPort: number | null;
	/** https://<magicdns>:<tailnetPort> while running AND served; else null. */
	tailnetUrl: string | null;
	startedAt: string | null;
	lastStoppedAt: string | null;
}

interface RegistryFile {
	version: 1;
	projects: Record<string, ProjectRecord>;
}

type Env = Record<string, string | undefined>;

export function learnHome(env: Env = process.env): string {
	return env.LH_HOME ? path.resolve(env.LH_HOME) : path.join(os.homedir(), ".learnharness");
}

export function registryFile(env: Env = process.env): string {
	return path.join(learnHome(env), "projects.json");
}

export function projectDataDir(projectPath: string): string {
	return path.join(projectPath, ".learnharness");
}

const intOrNull = (v: unknown): number | null => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Corrupt or missing file → empty registry; malformed records are dropped. */
export function readRegistry(env: Env = process.env): RegistryFile {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ registryFile(env), "utf-8"));
	} catch {
		return { version: 1, projects: {} };
	}
	const projects: Record<string, ProjectRecord> = {};
	const source = (raw as { projects?: unknown })?.projects;
	if (source && typeof source === "object" && !Array.isArray(source)) {
		for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
			const r = value as Record<string, unknown> | null;
			if (!r || typeof r !== "object" || r.path !== key || !path.isAbsolute(key)) continue;
			projects[key] = {
				path: key,
				dataDir: strOrNull(r.dataDir) ?? projectDataDir(key),
				pid: intOrNull(r.pid),
				serverPid: intOrNull(r.serverPid),
				port: intOrNull(r.port),
				url: strOrNull(r.url),
				tailnetPort: intOrNull(r.tailnetPort),
				tailnetUrl: strOrNull(r.tailnetUrl),
				startedAt: strOrNull(r.startedAt),
				lastStoppedAt: strOrNull(r.lastStoppedAt),
			};
		}
	}
	return { version: 1, projects };
}

function writeRegistry(registry: RegistryFile, env: Env): void {
	const file = registryFile(env);
	fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(/* turbopackIgnore: true */ tmp, `${JSON.stringify(registry, null, "\t")}\n`, { mode: 0o600 });
	fs.renameSync(/* turbopackIgnore: true */ tmp, file);
}

export function markRunning(
	projectPath: string,
	run: { pid: number; serverPid: number | null; port: number },
	env: Env = process.env,
): ProjectRecord {
	const registry = readRegistry(env);
	const record: ProjectRecord = {
		path: projectPath,
		dataDir: projectDataDir(projectPath),
		pid: run.pid,
		serverPid: run.serverPid,
		port: run.port,
		url: `http://127.0.0.1:${run.port}`,
		tailnetPort: registry.projects[projectPath]?.tailnetPort ?? null,
		tailnetUrl: null,
		startedAt: new Date().toISOString(),
		lastStoppedAt: registry.projects[projectPath]?.lastStoppedAt ?? null,
	};
	registry.projects[projectPath] = record;
	writeRegistry(registry, env);
	return record;
}

/** Clears the run fields — only when `pid` still owns the record, so a
 *  stale launcher exiting late can't erase a newer launcher's entry. */
export function markStopped(projectPath: string, pid: number, env: Env = process.env): void {
	const registry = readRegistry(env);
	const record = registry.projects[projectPath];
	if (!record || record.pid !== pid) return;
	registry.projects[projectPath] = {
		...record,
		pid: null,
		serverPid: null,
		port: null,
		url: null,
		tailnetUrl: null,
		lastStoppedAt: new Date().toISOString(),
	};
	writeRegistry(registry, env);
}

/** The project's svc:learn slot: its saved one, else a free slot, else
 *  the slot of the project stopped the longest (that project loses it).
 *  null when every slot belongs to a running project. Call after
 *  markRunning — the record must exist. */
export async function allocateTailnetPort(projectPath: string, env: Env = process.env): Promise<number | null> {
	const own = readRegistry(env).projects[projectPath];
	if (!own) throw new Error(`allocateTailnetPort: no record for ${projectPath}`);
	if (own.tailnetPort && TAILNET_PROJECT_PORTS.includes(own.tailnetPort)) return own.tailnetPort;

	const holders = Object.values(readRegistry(env).projects).filter(
		(r) => r.path !== projectPath && r.tailnetPort && TAILNET_PROJECT_PORTS.includes(r.tailnetPort),
	);
	const taken = new Set(holders.map((r) => r.tailnetPort));
	let port: number | null = TAILNET_PROJECT_PORTS.find((p) => !taken.has(p)) ?? null;
	let victim: string | null = null;
	if (port === null) {
		const stopped: ProjectRecord[] = [];
		for (const r of holders) if (!(await isRunning(r))) stopped.push(r);
		const since = (r: ProjectRecord) => r.lastStoppedAt ?? r.startedAt ?? "";
		stopped.sort((a, b) => since(a).localeCompare(since(b)));
		if (stopped[0]) {
			port = stopped[0].tailnetPort;
			victim = stopped[0].path;
		}
	}
	if (port === null) return null;

	const registry = readRegistry(env);
	const reclaimed = victim ? registry.projects[victim] : undefined;
	if (victim && reclaimed) registry.projects[victim] = { ...reclaimed, tailnetPort: null, tailnetUrl: null };
	const current = registry.projects[projectPath];
	if (current) registry.projects[projectPath] = { ...current, tailnetPort: port };
	writeRegistry(registry, env);
	return port;
}

/** Records the live tailnet URL — only while `pid` still owns the record. */
export function markTailnetServed(projectPath: string, pid: number, url: string, env: Env = process.env): void {
	const registry = readRegistry(env);
	const record = registry.projects[projectPath];
	if (!record || record.pid !== pid) return;
	registry.projects[projectPath] = { ...record, tailnetUrl: url };
	writeRegistry(registry, env);
}

export function pidAlive(pid: number | null): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function portResponds(port: number, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		const done = (ok: boolean) => {
			socket.destroy();
			resolve(ok);
		};
		socket.setTimeout(timeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

/** Live truth: an owning process is alive AND its port answers. */
export async function isRunning(record: ProjectRecord): Promise<boolean> {
	if (!record.port || !(pidAlive(record.pid) || pidAlive(record.serverPid))) return false;
	return portResponds(record.port);
}

export async function listProjectRecords(env: Env = process.env): Promise<Array<ProjectRecord & { running: boolean }>> {
	const records = Object.values(readRegistry(env).projects);
	return Promise.all(records.map(async (record) => ({ ...record, running: await isRunning(record) })));
}
