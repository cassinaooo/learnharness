/**
 * The Projects surface (GET/POST /api/projects): every `learn` project in
 * the registry, live-probed, plus "stop" — SIGTERM to the registered
 * launcher (it stops its `next start` child and records the stop).
 *
 * Stopping kills processes, and web mode has no API auth, so requests must
 * come from a LearnHarness page itself: loopback Host — or this machine's
 * tailnet name when the launcher published it there (LH_TAILNET_HOST;
 * an attacker can't point that name at us, so DNS rebinding, where Origin
 * and Host both name the attacker's domain, stays defeated) — matching
 * Origin, no cross-site fetch metadata, and JSON (forces a CORS preflight
 * that nothing here grants). Only PIDs from the registry are ever signalled.
 */
import path from "node:path";
import type { ProjectInfo } from "../core/contracts/projects.ts";
import { isRunning, listProjectRecords, pidAlive, readRegistry } from "../store/projects-registry.ts";
import { configuredTailnetHost } from "../store/tailnet.ts";
import { addressedRequestOrigin } from "./request-origin.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function currentProject(): string | null {
	return process.env.LH_PROJECT_DIR ? path.resolve(process.env.LH_PROJECT_DIR) : null;
}

/** Running first, then most recently active. */
export async function projectList(): Promise<ProjectInfo[]> {
	const current = currentProject();
	const records = await listProjectRecords();
	const activity = (p: ProjectInfo) => (p.running ? p.startedAt : p.lastStoppedAt ?? p.startedAt) ?? "";
	return records
		.map((r) => ({
			path: r.path,
			name: path.basename(r.path) || r.path,
			running: r.running,
			url: r.running ? r.url : null,
			port: r.running ? r.port : null,
			tailnetUrl: r.running ? r.tailnetUrl : null,
			startedAt: r.startedAt,
			lastStoppedAt: r.lastStoppedAt,
			current: r.path === current,
		}))
		.sort((a, b) => Number(b.running) - Number(a.running) || activity(b).localeCompare(activity(a)));
}

export type StopOutcome = { ok: true } | { ok: false; status: number; error: string };

/** Signals after a short delay so the HTTP reply leaves first — stopping
 *  the CURRENT project kills the very server answering this request. */
export async function stopProject(projectPath: string): Promise<StopOutcome> {
	const record = readRegistry().projects[projectPath];
	if (!record) return { ok: false, status: 404, error: "Unknown project." };
	if (!(await isRunning(record))) return { ok: false, status: 409, error: "Project is not running." };
	const pids = [record.pid, record.serverPid].filter((pid): pid is number => pidAlive(pid));
	setTimeout(() => {
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
	}, 150);
	return { ok: true };
}

/** See the module comment. `write` adds the Origin + JSON requirements. */
export function projectsRequestAllowed(request: Request, write: boolean): boolean {
	const origin = addressedRequestOrigin(request);
	if (!origin) return false;
	const { hostname } = new URL(origin);
	if (!LOOPBACK.has(hostname) && hostname !== configuredTailnetHost()) return false;
	const site = request.headers.get("sec-fetch-site");
	if (site && site !== "same-origin" && site !== "none") return false;
	if (!write) return true;
	if (request.headers.get("origin") !== origin) return false;
	return request.headers.get("content-type")?.split(";")[0]?.trim() === "application/json";
}
