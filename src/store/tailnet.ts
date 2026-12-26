/**
 * Tailnet exposure through ONE Tailscale Service, svc:learn (owner,
 * 2026-11-16): `npm run dev` at https://learn.<tailnet>.ts.net and `learn`
 * projects at https://learn.<tailnet>.ts.net:8444…8453. The servers stay
 * on 127.0.0.1; `tailscale serve --service=svc:learn` terminates HTTPS and
 * proxies each port to its local server.
 *
 * THE RULE THAT SHAPES THIS (verified live 2026-11-16): Tailscale only
 * routes to a service host that serves EVERY port the service declares —
 * one unmapped port takes the whole service down. A mapping whose backend
 * is dead still counts (visitors get a 502). So all 11 ports are mapped at
 * all times: a running app's port points at its server, every other port
 * at IDLE_TARGET. Ports are re-pointed in place, never turned off.
 *
 * The service definition, policy entries and the initial idle mappings are
 * created once by `npm run tailnet:setup` (scripts/tailnet-setup.mjs, the
 * only code that uses TS_API_KEY). Launchers only use the local CLI; any
 * failure means "loopback only for this launch", never a blocked startup.
 *
 * Trust model: the tailnet itself (owner's decision) — no per-user check of
 * the Tailscale-User-Login header.
 *
 * Imported by bin/learn.mjs and scripts/*.mjs through Node's type
 * stripping, so: node builtins only, erasable TypeScript only.
 */
import { spawn, spawnSync } from "node:child_process";

export const TAILNET_SERVICE = "svc:learn";
/** The tag allowed to host svc:learn (the tailnet's server tag). */
export const TAILNET_HOST_TAG = "tag:server";
/** `npm run dev` → https://learn.<tailnet>.ts.net (no port). */
export const TAILNET_DEV_PORT = 443;
/** `learn` project slots — assigned per project, kept across restarts. */
export const TAILNET_PROJECT_PORTS: readonly number[] = Array.from({ length: 10 }, (_, i) => 8444 + i);
export const TAILNET_ALL_PORTS: readonly number[] = [TAILNET_DEV_PORT, ...TAILNET_PROJECT_PORTS];
/** Port list for the service definition and the grant. */
export const TAILNET_PORT_SPECS: readonly string[] = [
	`tcp:${TAILNET_DEV_PORT}`,
	`tcp:${TAILNET_PROJECT_PORTS[0]}-${TAILNET_PROJECT_PORTS[TAILNET_PROJECT_PORTS.length - 1]}`,
];
/** Where unused ports point: a socket that can't exist (/var/empty is
 *  root-owned), so idle ports answer 502 and no other local process can
 *  ever be served through them. */
export const IDLE_TARGET = "unix:/var/empty/learnharness-idle.sock";

const STATUS_TIMEOUT_MS = 3_000;
const SERVE_TIMEOUT_MS = 15_000;

type Env = Record<string, string | undefined>;

export type TailnetDetection = { host: string; reason: null } | { host: null; reason: string };
export type ServeOutcome = { ok: true } | { ok: false; reason: string };

export const SETUP_HINT = "svc:learn is not set up on this Mac — run `npm run tailnet:setup`";

/** The service host our launcher published under (LH_TAILNET_HOST). Set
 *  only by our launchers, after detectTailnet() confirmed it. */
export function configuredTailnetHost(env: Env = process.env): string | null {
	const host = env.LH_TAILNET_HOST?.trim().toLowerCase();
	return host || null;
}

export function tailnetUrl(host: string, port: number): string {
	return port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

export function serviceHost(magicDnsSuffix: string): string {
	return `${TAILNET_SERVICE.slice("svc:".length)}.${magicDnsSuffix.replace(/\.$/, "").toLowerCase()}`;
}

/** Pure: interpret `tailscale status --json`. Exposure needs a running
 *  backend and this machine approved as a host of svc:learn. */
export function parseTailnetStatus(json: string): TailnetDetection {
	let status: {
		BackendState?: unknown;
		MagicDNSSuffix?: unknown;
		Self?: { CapMap?: Record<string, unknown> | null } | null;
	} | null;
	try {
		status = JSON.parse(json);
	} catch {
		return { host: null, reason: "unreadable `tailscale status` output" };
	}
	if (status?.BackendState !== "Running") {
		return { host: null, reason: `tailscale is not connected (${String(status?.BackendState ?? "unknown")})` };
	}
	const suffix = typeof status.MagicDNSSuffix === "string" ? status.MagicDNSSuffix : "";
	if (!suffix) return { host: null, reason: "MagicDNS is not enabled for this tailnet" };
	const hosted = status.Self?.CapMap?.["service-host"];
	const approved = Array.isArray(hosted) && hosted.some((entry) => entry && typeof entry === "object" && TAILNET_SERVICE in entry);
	if (!approved) return { host: null, reason: SETUP_HINT };
	return { host: serviceHost(suffix), reason: null };
}

type RunResult = { ok: boolean; stdout: string; reason: string };

function runTailscale(args: string[], timeoutMs: number): Promise<RunResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (result: RunResult) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		const child = spawn("tailscale", args, { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (error: NodeJS.ErrnoException) =>
			finish({ ok: false, stdout, reason: error.code === "ENOENT" ? "tailscale CLI not found" : error.message }),
		);
		child.on("close", (code, signal) => {
			if (code === 0) return finish({ ok: true, stdout, reason: "" });
			const detail = (stderr.trim() || stdout.trim()).split("\n").find((line) => line.trim()) ?? "";
			finish({
				ok: false,
				stdout,
				reason: signal ? `\`tailscale ${args[0]}\` did not finish within ${timeoutMs / 1000}s` : detail.trim() || `tailscale exited ${code}`,
			});
		});
	});
}

const serveArgs = (port: number, target: string) => ["serve", "--bg", `--service=${TAILNET_SERVICE}`, `--https=${port}`, target];

export async function detectTailnet(): Promise<TailnetDetection> {
	const result = await runTailscale(["status", "--json"], STATUS_TIMEOUT_MS);
	if (!result.ok) return { host: null, reason: result.reason };
	return parseTailnetStatus(result.stdout);
}

/** Points a service port at a local server (re-pointed in place). */
export async function pointSlot(port: number, localPort: number): Promise<ServeOutcome> {
	const result = await runTailscale(serveArgs(port, `http://127.0.0.1:${localPort}`), SERVE_TIMEOUT_MS);
	return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

/** Points a service port back at IDLE_TARGET. Synchronous and best-effort,
 *  so exit handlers can call it. Never `off`: see the module comment. */
export function idleSlot(port: number): void {
	try {
		spawnSync("tailscale", serveArgs(port, IDLE_TARGET), { stdio: "ignore", timeout: SERVE_TIMEOUT_MS });
	} catch {
		/* no CLI — nothing to re-point */
	}
}

// ─── Policy (used by scripts/tailnet-setup.mjs) ───────────────────────────

type Grant = { src?: unknown; dst?: unknown; ip?: unknown; [key: string]: unknown };
export type TailnetPolicy = {
	autoApprovers?: { services?: Record<string, unknown>; [key: string]: unknown };
	grants?: Grant[];
	[key: string]: unknown;
};

export const TAILNET_GRANT: Readonly<{ src: string[]; dst: string[]; ip: string[] }> = {
	src: ["autogroup:member"],
	dst: [TAILNET_SERVICE],
	ip: [...TAILNET_PORT_SPECS],
};

const sameSet = (a: unknown, b: readonly string[]) =>
	Array.isArray(a) && a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** Pure and idempotent: adds svc:learn's auto-approver and grant when
 *  missing, touching nothing else. */
export function mergeServicePolicy(policy: TailnetPolicy): { policy: TailnetPolicy; changed: boolean } {
	const next = structuredClone(policy);
	let changed = false;
	const autoApprovers = (next.autoApprovers ??= {});
	const services = (autoApprovers.services ??= {});
	const approvers = Array.isArray(services[TAILNET_SERVICE]) ? (services[TAILNET_SERVICE] as unknown[]) : [];
	if (!approvers.includes(TAILNET_HOST_TAG)) {
		services[TAILNET_SERVICE] = [...approvers, TAILNET_HOST_TAG];
		changed = true;
	}
	const grants = (next.grants ??= []);
	const granted = grants.some(
		(g) => sameSet(g.dst, TAILNET_GRANT.dst) && sameSet(g.src, TAILNET_GRANT.src) && sameSet(g.ip, TAILNET_GRANT.ip),
	);
	if (!granted) {
		grants.push({ src: [...TAILNET_GRANT.src], dst: [...TAILNET_GRANT.dst], ip: [...TAILNET_GRANT.ip] });
		changed = true;
	}
	return { policy: next, changed };
}
