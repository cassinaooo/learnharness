#!/usr/bin/env node
/**
 * `npm run tailnet:setup` — one-time (idempotent) setup of the svc:learn
 * Tailscale Service that `npm run dev` and `learn` publish through
 * (src/store/tailnet.ts). The ONLY code that uses TS_API_KEY (.env.local);
 * the launchers just use the local tailscale CLI afterwards.
 *
 *   1. Service definition svc:learn with ports 443 + 8444–8453.
 *   2. Policy: auto-approver svc:learn → tag:server, and a grant
 *      autogroup:member → svc:learn on those ports (ETag-guarded; refuses
 *      to rewrite a policy that has comments — JSON round-trips drop them).
 *   3. This Mac maps every port that has no mapping yet to IDLE_TARGET
 *      (Tailscale only routes to a host serving ALL declared ports).
 *   4. Waits until this Mac is an approved host and the route is primary.
 *
 * Re-run any time (e.g. after re-tagging the Mac); it only adds what's missing.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	idleSlot,
	mergeServicePolicy,
	serviceHost,
	TAILNET_ALL_PORTS,
	TAILNET_HOST_TAG,
	TAILNET_PORT_SPECS,
	TAILNET_SERVICE,
	tailnetUrl,
} from "../src/store/tailnet.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const API = "https://api.tailscale.com/api/v2/tailnet/-";
const VERIFY_TIMEOUT_MS = 120_000;

const say = (message) => console.log(`[tailnet:setup] ${message}`);
const fail = (message) => {
	console.error(`[tailnet:setup] ${message}`);
	process.exit(1);
};

function tailscaleJson(args) {
	const result = spawnSync("tailscale", args, { encoding: "utf8", timeout: 15_000 });
	if (result.error) fail(result.error.code === "ENOENT" ? "tailscale CLI not found." : result.error.message);
	if (result.status !== 0) fail(`\`tailscale ${args.join(" ")}\` failed: ${(result.stderr || result.stdout).trim()}`);
	return JSON.parse(result.stdout || "{}");
}

function loadKey() {
	if (!process.env.TS_API_KEY) {
		try {
			process.loadEnvFile(path.join(ROOT, ".env.local"));
		} catch {
			/* no .env.local */
		}
	}
	const key = process.env.TS_API_KEY?.trim();
	if (!key) fail("TS_API_KEY is not set (add it to .env.local).");
	return key;
}

function api(key) {
	return async (method, route, { body, headers } = {}) => {
		const res = await fetch(`${API}${route}`, {
			method,
			headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(60_000),
		});
		return res;
	};
}

async function errorText(res) {
	const text = await res.text().catch(() => "");
	try {
		return JSON.parse(text).message ?? text;
	} catch {
		return text || res.statusText;
	}
}

const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

async function ensureService(call, hostname) {
	const route = `/vip-services/${TAILNET_SERVICE}`;
	const res = await call("GET", route);
	if (res.status === 404) {
		const created = await call("PUT", route, {
			body: {
				name: TAILNET_SERVICE,
				comment: `LearnHarness on ${hostname}: npm run dev (443) + learn projects (8444-8453)`,
				ports: [...TAILNET_PORT_SPECS],
			},
		});
		if (!created.ok) fail(`creating ${TAILNET_SERVICE} failed: ${await errorText(created)}`);
		const service = await created.json();
		say(`created ${TAILNET_SERVICE} (${service.addrs?.join(", ")})`);
		return service;
	}
	if (!res.ok) fail(`reading ${TAILNET_SERVICE} failed: ${await errorText(res)}`);
	const service = await res.json();
	if (sameSet(service.ports, TAILNET_PORT_SPECS)) {
		say(`${TAILNET_SERVICE} already defined`);
		return service;
	}
	const updated = await call("PUT", route, { body: { ...service, ports: [...TAILNET_PORT_SPECS] } });
	if (!updated.ok) fail(`updating ${TAILNET_SERVICE} ports failed: ${await errorText(updated)}`);
	say(`${TAILNET_SERVICE} ports set to ${TAILNET_PORT_SPECS.join(", ")}`);
	return updated.json();
}

/** Strips JSON strings, then looks for comment markers. */
function hasComments(hujson) {
	const code = hujson.replace(/"(?:[^"\\]|\\.)*"/g, '""');
	return code.includes("//") || code.includes("/*");
}

async function ensurePolicy(call) {
	for (let attempt = 0; attempt < 2; attempt++) {
		const raw = await call("GET", "/acl", { headers: { Accept: "application/hujson" } });
		if (!raw.ok) fail(`reading the policy failed: ${await errorText(raw)}`);
		if (hasComments(await raw.text())) {
			const { policy } = mergeServicePolicy({});
			fail(
				"your tailnet policy has comments, which an API rewrite would drop. Add these entries by hand in the admin console, then re-run:\n" +
					JSON.stringify(policy, null, 2),
			);
		}
		const res = await call("GET", "/acl", { headers: { Accept: "application/json" } });
		if (!res.ok) fail(`reading the policy failed: ${await errorText(res)}`);
		const etag = res.headers.get("etag");
		const { policy, changed } = mergeServicePolicy(await res.json());
		if (!changed) return say("policy already has the svc:learn auto-approver and grant");
		const saved = await call("POST", "/acl", { body: policy, headers: etag ? { "If-Match": etag } : {} });
		if (saved.ok) return say(`policy: added auto-approver ${TAILNET_SERVICE} → ${TAILNET_HOST_TAG} and grant autogroup:member → ${TAILNET_SERVICE}`);
		if (saved.status !== 412) fail(`updating the policy failed: ${await errorText(saved)}`);
		say("policy changed concurrently; retrying once");
	}
	fail("the policy kept changing during setup; re-run later.");
}

function mappedPorts(host) {
	const web = tailscaleJson(["serve", "status", "--json"]).Services?.[TAILNET_SERVICE]?.Web ?? {};
	return new Set(TAILNET_ALL_PORTS.filter((port) => web[`${host}:${port}`]));
}

async function main() {
	const status = tailscaleJson(["status", "--json"]);
	if (status.BackendState !== "Running") fail(`tailscale is not connected (${status.BackendState}).`);
	if (!status.Self?.Tags?.includes(TAILNET_HOST_TAG)) fail(`this machine must be tagged ${TAILNET_HOST_TAG} to host ${TAILNET_SERVICE}.`);
	if (!status.MagicDNSSuffix) fail("MagicDNS is not enabled for this tailnet.");
	const host = serviceHost(status.MagicDNSSuffix);

	const call = api(loadKey());
	const service = await ensureService(call, status.Self.HostName ?? "this Mac");
	await ensurePolicy(call);

	const already = mappedPorts(host);
	const missing = TAILNET_ALL_PORTS.filter((port) => !already.has(port));
	for (const port of missing) idleSlot(port);
	const mapped = mappedPorts(host);
	const unmapped = TAILNET_ALL_PORTS.filter((port) => !mapped.has(port));
	if (unmapped.length) fail(`could not map port(s) ${unmapped.join(", ")} on ${TAILNET_SERVICE}.`);
	say(missing.length ? `mapped ${missing.length} idle port(s); all ${TAILNET_ALL_PORTS.length} ports are served` : "all ports already served");

	const route = service.addrs?.[0] ? `${service.addrs[0]}/32` : null;
	const deadline = Date.now() + VERIFY_TIMEOUT_MS;
	say("waiting for host approval and routing…");
	while (Date.now() < deadline) {
		const self = tailscaleJson(["status", "--json"]).Self ?? {};
		const hosted = (self.CapMap?.["service-host"] ?? []).some((entry) => entry && TAILNET_SERVICE in entry);
		const primary = route ? (self.PrimaryRoutes ?? []).includes(route) : hosted;
		if (hosted && primary) {
			say(`ready: npm run dev → ${tailnetUrl(host, TAILNET_ALL_PORTS[0])}`);
			say(`       learn projects → ${tailnetUrl(host, TAILNET_ALL_PORTS[1])} … :${TAILNET_ALL_PORTS.at(-1)}`);
			return;
		}
		await new Promise((r) => setTimeout(r, 5_000));
	}
	fail(`${TAILNET_SERVICE} is configured but this Mac isn't routing it yet; check Services in the admin console, then re-run.`);
}

main().catch((error) => fail(error?.stack ?? String(error)));
