#!/usr/bin/env node
/**
 * `npm run dev` — `next dev` on a free 127.0.0.1 port, also published on the
 * tailnet through the svc:learn Tailscale Service when it is set up
 * (src/store/tailnet.ts; `npm run tailnet:setup`): https://learn.<tailnet>.ts.net.
 * The dev server itself stays on loopback; LH_TAILNET_HOST lets
 * next.config.ts allow that origin for dev assets/HMR and lets the
 * same-origin guards accept it. Any tailnet failure only prints a hint.
 * Extra arguments pass through to `next dev`.
 */
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { portResponds } from "../src/store/projects-registry.ts";
import { detectTailnet, idleSlot, pointSlot, TAILNET_DEV_PORT, tailnetUrl } from "../src/store/tailnet.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");

const say = (message) => console.log(`[dev] ${message}`);

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

async function waitUntilServing(port, child) {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) return false;
		if (await portResponds(port, 300)) return true;
		await new Promise((r) => setTimeout(r, 200));
	}
	return false;
}

async function main() {
	const [port, tailnet] = await Promise.all([freePort(), detectTailnet()]);
	const env = { ...process.env };
	delete env.LH_TAILNET_HOST;
	if (tailnet.host) env.LH_TAILNET_HOST = tailnet.host;

	const child = spawn(process.execPath, [NEXT_BIN, "dev", "-p", String(port), "-H", "127.0.0.1", ...process.argv.slice(2)], {
		cwd: ROOT,
		stdio: "inherit",
		env,
	});
	/** Set BEFORE pointSlot, so a stop mid-publish still idles the port. */
	let served = false;
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			if (child.exitCode === null) child.kill(signal);
		});
	}
	child.on("exit", (code, signal) => {
		if (served) idleSlot(TAILNET_DEV_PORT);
		process.exit(code ?? (signal ? 0 : 1));
	});

	if (!tailnet.host) return say(`tailnet: skipped (${tailnet.reason})`);
	if (!(await waitUntilServing(port, child))) return say("tailnet: skipped (dev server did not answer within 60s)");
	served = true;
	const outcome = await pointSlot(TAILNET_DEV_PORT, port);
	if (outcome.ok) {
		say(`tailnet → ${tailnetUrl(tailnet.host, TAILNET_DEV_PORT)}`);
	} else {
		served = false;
		idleSlot(TAILNET_DEV_PORT);
		say(`tailnet: skipped (${outcome.reason})`);
	}
}

main().catch((error) => {
	console.error(`[dev] ${error?.stack ?? String(error)}`);
	process.exit(1);
});
