#!/usr/bin/env node
/**
 * `learn [folder]` — run LearnHarness for one project folder.
 *
 * - Project data AND settings live persistently in `<folder>/.learnharness/`:
 *   chats (all modes), graph, jobs, plugins-state.json, plugin data,
 *   settings.json (LH_SETTINGS_FILE), and prompts/ (LH_PROMPTS_DIR).
 *   On first run of a new folder, settings.json and prompts/ are seeded once
 *   from ~/.learnharness/ (or this checkout's data/). Keys (auth.json,
 *   .env.local) stay at the checkout.
 * - One shared production build; rebuilt when sources are newer than it,
 *   but never underneath other running projects.
 * - Serves on a free 127.0.0.1 port in the foreground (Ctrl+C stops) and
 *   opens the browser. A folder that is already running just opens.
 * - Registered in ~/.learnharness/projects.json for the Projects dialog.
 * - Also published on the tailnet through the svc:learn Tailscale Service
 *   when it is set up (src/store/tailnet.ts; `npm run tailnet:setup`):
 *   https://learn.<tailnet>.ts.net:<slot>, one of 10 slots (8444–8453) kept
 *   per project. The server stays on 127.0.0.1; failures only print a hint.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	allocateTailnetPort,
	learnHome,
	listProjectRecords,
	markRunning,
	markStopped,
	markTailnetServed,
	portResponds,
	projectDataDir,
	readRegistry,
	isRunning,
} from "../src/store/projects-registry.ts";
import { detectTailnet, idleSlot, pointSlot, tailnetUrl } from "../src/store/tailnet.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const BUILD_ID = path.join(ROOT, ".next", "BUILD_ID");
const SOURCE_DIRS = ["app", "components", "src", "lib", "public"];
const SOURCE_FILES = ["config.ts", "next.config.ts", "proxy.ts", "package.json", "package-lock.json", "tsconfig.json", "postcss.config.mjs"];

const say = (message) => console.log(`[learn] ${message}`);
const fail = (message) => {
	console.error(`[learn] ${message}`);
	process.exit(1);
};

function usage() {
	console.log("usage: learn [folder]   (default: current folder)");
	console.log("Runs LearnHarness with this folder's data in <folder>/.learnharness/.");
}

function newestMtime(target) {
	let stat;
	try { stat = fs.statSync(target); } catch { return 0; }
	if (!stat.isDirectory()) return stat.mtimeMs;
	let newest = 0;
	for (const entry of fs.readdirSync(target)) newest = Math.max(newest, newestMtime(path.join(target, entry)));
	return newest;
}

function buildIsStale() {
	let built;
	try { built = fs.statSync(BUILD_ID).mtimeMs; } catch { return "missing"; }
	const newest = Math.max(
		...SOURCE_DIRS.map((d) => newestMtime(path.join(ROOT, d))),
		...SOURCE_FILES.map((f) => newestMtime(path.join(ROOT, f))),
	);
	return newest > built ? "stale" : null;
}

function seedProjectSettings(dataDir, home) {
	fs.mkdirSync(dataDir, { recursive: true });
	const settings = path.join(dataDir, "settings.json");
	if (!fs.existsSync(settings)) {
		const homeSettings = path.join(home, "settings.json");
		const repoSettings = path.join(ROOT, "data", "settings.json");
		const source = fs.existsSync(homeSettings) ? homeSettings : fs.existsSync(repoSettings) ? repoSettings : null;
		if (source) {
			fs.copyFileSync(source, settings);
			say(`project settings seeded from ${source}`);
		}
	}
	const prompts = path.join(dataDir, "prompts");
	if (!fs.existsSync(prompts)) {
		const homePrompts = path.join(home, "prompts");
		const repoPrompts = path.join(ROOT, "data", "prompts");
		const source = fs.existsSync(homePrompts) ? homePrompts : fs.existsSync(repoPrompts) ? repoPrompts : null;
		if (source) fs.cpSync(source, prompts, { recursive: true });
	}
	return { settings, prompts };
}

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

function openBrowser(url) {
	const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? null : "xdg-open";
	if (!opener) return say(`open ${url}`);
	const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
	child.on("error", () => say(`open ${url}`));
	child.unref();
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
	const args = process.argv.slice(2);
	if (args.includes("-h") || args.includes("--help")) return usage();
	if (args.length > 1) {
		usage();
		process.exit(1);
	}
	let project;
	try { project = fs.realpathSync(path.resolve(args[0] ?? ".")); } catch { fail(`no such folder: ${args[0]}`); }
	if (!fs.statSync(project).isDirectory()) fail(`not a folder: ${project}`);

	// Already running → just open it.
	const existing = readRegistry().projects[project];
	if (existing && existing.url && (await isRunning(existing))) {
		say(`${path.basename(project)} is already running at ${existing.url}`);
		if (existing.tailnetUrl) say(`tailnet → ${existing.tailnetUrl}`);
		openBrowser(existing.url);
		return;
	}

	const stale = buildIsStale();
	if (stale) {
		const others = (await listProjectRecords()).filter((r) => r.running);
		if (others.length > 0) {
			const names = others.map((r) => path.basename(r.path)).join(", ");
			if (stale === "missing") fail(`no build yet and other projects are running (${names}); stop them first.`);
			say(`sources changed since the last build, but ${names} still running on it; using the existing build.`);
		} else {
			say(stale === "missing" ? "building LearnHarness (first run)…" : "sources changed — rebuilding…");
			const build = spawnSync(process.execPath, [NEXT_BIN, "build"], { cwd: ROOT, stdio: "inherit" });
			if (build.status !== 0) fail("build failed.");
		}
	}

	const home = learnHome();
	const dataDir = projectDataDir(project);
	const projectConfig = seedProjectSettings(dataDir, home);
	const port = await freePort();
	const tailnet = await detectTailnet();

	const env = {
		...process.env,
		LH_DATA_DIR: dataDir,
		LH_SETTINGS_FILE: projectConfig.settings,
		LH_PROMPTS_DIR: projectConfig.prompts,
		LH_PROJECT_DIR: project,
	};
	delete env.LH_TAILNET_HOST;
	if (tailnet.host) env.LH_TAILNET_HOST = tailnet.host;
	const child = spawn(process.execPath, [NEXT_BIN, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: ROOT, stdio: "inherit", env });
	markRunning(project, { pid: process.pid, serverPid: child.pid ?? null, port });
	/** Set BEFORE pointSlot, so a stop mid-publish still idles the slot. */
	let servedTailnetPort = null;

	let stopping = false;
	const stop = (signal) => {
		if (stopping) return;
		stopping = true;
		if (child.exitCode === null) child.kill(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(signal));
	child.on("exit", (code, signal) => {
		if (servedTailnetPort) idleSlot(servedTailnetPort);
		markStopped(project, process.pid);
		if (!stopping) say(`server exited (${signal ?? code}).`);
		process.exit(stopping ? 0 : code ?? 1);
	});

	const url = `http://127.0.0.1:${port}`;
	if (await waitUntilServing(port, child)) {
		say(`${path.basename(project)} → ${url}  (data: ${dataDir}; Ctrl+C to stop)`);
		openBrowser(url);
		if (!tailnet.host) {
			say(`tailnet: skipped (${tailnet.reason})`);
		} else {
			const tailnetPort = await allocateTailnetPort(project);
			if (tailnetPort === null) {
				say("tailnet: skipped (all 10 svc:learn slots belong to running projects; stop one to free its slot)");
				return;
			}
			servedTailnetPort = tailnetPort;
			const outcome = await pointSlot(tailnetPort, port);
			if (outcome.ok) {
				const served = tailnetUrl(tailnet.host, tailnetPort);
				markTailnetServed(project, process.pid, served);
				say(`tailnet → ${served}`);
			} else {
				servedTailnetPort = null;
				idleSlot(tailnetPort);
				say(`tailnet: skipped (${outcome.reason})`);
			}
		}
	} else if (child.exitCode === null) {
		say(`server did not answer on ${url} within 60s; still waiting (Ctrl+C to stop).`);
	}
}

main().catch((error) => fail(error?.stack ?? String(error)));
