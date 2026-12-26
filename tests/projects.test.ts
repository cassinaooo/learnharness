import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-projects-"));
process.env.LH_HOME = home;
process.env.LH_DATA_DIR = path.join(home, "data");
process.env.LH_AUTH_FILE = path.join(home, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const registry = await import("../src/store/projects-registry.ts");
const { projectList, projectsRequestAllowed, stopProject } = await import("../src/server/projects.ts");
const { GET, POST } = await import("../app/api/projects/route.ts");

function listen(): Promise<{ port: number; close: () => Promise<void> }> {
	return new Promise((resolve) => {
		const server = net.createServer((s) => s.end());
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;
			resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
		});
	});
}

const req = (method: string, headers: Record<string, string>, body?: unknown) =>
	new Request("http://127.0.0.1:4000/api/projects", { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const sameOrigin = { host: "127.0.0.1:4000", origin: "http://127.0.0.1:4000", "sec-fetch-site": "same-origin", "content-type": "application/json" };

it("a missing or corrupt registry reads as empty", () => {
	assert.deepEqual(registry.readRegistry().projects, {});
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(registry.registryFile(), "{not json");
	assert.deepEqual(registry.readRegistry().projects, {});
});

it("markRunning then markStopped round-trips, and only the owning pid can stop", () => {
	const p = path.join(home, "alpha");
	const rec = registry.markRunning(p, { pid: 111, serverPid: 112, port: 5555 });
	assert.equal(rec.url, "http://127.0.0.1:5555");
	assert.equal(rec.dataDir, path.join(p, ".learnharness"));
	registry.markStopped(p, 999);
	assert.equal(registry.readRegistry().projects[p]?.pid, 111, "a foreign pid must not clear the record");
	registry.markStopped(p, 111);
	const stopped = registry.readRegistry().projects[p]!;
	assert.equal(stopped.pid, null);
	assert.equal(stopped.port, null);
	assert.ok(stopped.lastStoppedAt);
});

it("running is probed live: alive pid AND answering port", async () => {
	const server = await listen();
	const live = path.join(home, "live");
	const dead = path.join(home, "dead");
	registry.markRunning(live, { pid: process.pid, serverPid: null, port: server.port });
	registry.markRunning(dead, { pid: 2 ** 22 + 12345, serverPid: null, port: server.port });
	const list = await projectList();
	assert.equal(list.find((p) => p.path === live)?.running, true);
	assert.equal(list.find((p) => p.path === dead)?.running, false, "a dead pid is stopped even if the port answers");
	assert.equal(list[0]?.running, true, "running projects sort first");
	await server.close();
	assert.equal((await projectList()).find((p) => p.path === live)?.running, false, "a closed port is stopped");
});

it("marks the current project from LH_PROJECT_DIR", async () => {
	process.env.LH_PROJECT_DIR = path.join(home, "alpha");
	assert.equal((await projectList()).find((p) => p.path === process.env.LH_PROJECT_DIR)?.current, true);
	delete process.env.LH_PROJECT_DIR;
});

it("stop refuses unknown and stopped projects", async () => {
	assert.deepEqual(await stopProject("/nope"), { ok: false, status: 404, error: "Unknown project." });
	assert.equal((await stopProject(path.join(home, "alpha"))).ok, false);
});

it("guards: loopback host, same-origin, JSON for writes", () => {
	assert.equal(projectsRequestAllowed(req("POST", sameOrigin), true), true);
	assert.equal(projectsRequestAllowed(req("GET", { host: "127.0.0.1:4000" }), false), true);
	assert.equal(projectsRequestAllowed(req("POST", { ...sameOrigin, host: "evil.test:4000", origin: "http://evil.test:4000" }), true), false, "DNS rebinding: non-loopback host");
	assert.equal(projectsRequestAllowed(req("GET", { host: "evil.test:4000" }), false), false);
	assert.equal(projectsRequestAllowed(req("POST", { ...sameOrigin, origin: "http://evil.test" }), true), false, "foreign origin");
	assert.equal(projectsRequestAllowed(req("POST", { ...sameOrigin, "sec-fetch-site": "cross-site" }), true), false);
	assert.equal(projectsRequestAllowed(req("POST", { ...sameOrigin, "content-type": "text/plain" }), true), false, "simple-request CSRF");
	const { origin: _drop, ...noOrigin } = sameOrigin;
	assert.equal(projectsRequestAllowed(req("POST", noOrigin), true), false);
});

it("route: GET lists, POST validates and guards", async () => {
	const list = await GET(req("GET", { host: "127.0.0.1:4000" }));
	assert.equal(list.status, 200);
	assert.ok(Array.isArray((await list.json()).projects));
	assert.equal((await POST(req("POST", { ...sameOrigin, origin: "http://evil.test" }, { action: "stop", path: "/x" }))).status, 403);
	assert.equal((await POST(req("POST", sameOrigin, { action: "start", path: "/x" }))).status, 400);
	assert.equal((await POST(req("POST", sameOrigin, { action: "stop", path: "/x" }))).status, 404);
});

it("svc:learn slots: assigned once from 8444, unique, kept across stops; URL only while served", async () => {
	const a = path.join(home, "tn-a");
	const b = path.join(home, "tn-b");
	registry.markRunning(a, { pid: 201, serverPid: null, port: 6001 });
	registry.markRunning(b, { pid: 202, serverPid: null, port: 6002 });
	const portA = await registry.allocateTailnetPort(a);
	const portB = await registry.allocateTailnetPort(b);
	assert.equal(portA, 8444);
	assert.equal(portB, 8445);
	assert.equal(await registry.allocateTailnetPort(a), portA, "reused, not reallocated");

	registry.markTailnetServed(a, 999, "https://x:8444");
	assert.equal(registry.readRegistry().projects[a]?.tailnetUrl, null, "a foreign pid must not publish");
	registry.markTailnetServed(a, 201, "https://x:8444");
	assert.equal(registry.readRegistry().projects[a]?.tailnetUrl, "https://x:8444");

	registry.markStopped(a, 201);
	const stopped = registry.readRegistry().projects[a]!;
	assert.equal(stopped.tailnetUrl, null, "stop clears the live URL");
	assert.equal(stopped.tailnetPort, portA, "stop keeps the slot");
	registry.markRunning(a, { pid: 203, serverPid: null, port: 6003 });
	assert.equal(registry.readRegistry().projects[a]?.tailnetPort, portA, "restart keeps the slot");
	assert.equal(registry.readRegistry().projects[a]?.tailnetUrl, null, "restart starts unpublished");
	await assert.rejects(registry.allocateTailnetPort(path.join(home, "unknown")));
	registry.markStopped(a, 203);
	registry.markStopped(b, 202);
});

it("svc:learn slots: a full house reclaims the longest-stopped slot, or gives null when all run", async () => {
	const slotHome = fs.mkdtempSync(path.join(os.tmpdir(), "lh-slots-"));
	const env = { LH_HOME: slotHome };
	const server = await listen();
	try {
		const projects = Array.from({ length: 10 }, (_, i) => path.join(slotHome, `p${i}`));
		for (const [i, p] of projects.entries()) {
			registry.markRunning(p, { pid: process.pid, serverPid: null, port: server.port }, env);
			assert.equal(await registry.allocateTailnetPort(p, env), 8444 + i);
		}
		const extra = path.join(slotHome, "extra");
		registry.markRunning(extra, { pid: process.pid, serverPid: null, port: server.port }, env);
		assert.equal(await registry.allocateTailnetPort(extra, env), null, "all 10 slots belong to running projects");
		assert.equal(registry.readRegistry(env).projects[extra]?.tailnetPort, null);

		// p3 stopped first, p7 later → p3's slot is reclaimed.
		const stopAt = (p: string, iso: string) => {
			registry.markStopped(p, process.pid, env);
			const file = registry.registryFile(env);
			const data = JSON.parse(fs.readFileSync(file, "utf-8"));
			data.projects[p].lastStoppedAt = iso;
			fs.writeFileSync(file, JSON.stringify(data));
		};
		stopAt(projects[7]!, "2026-11-02T00:00:00.000Z");
		stopAt(projects[3]!, "2026-11-01T00:00:00.000Z");
		assert.equal(await registry.allocateTailnetPort(extra, env), 8447, "takes p3's slot");
		const after = registry.readRegistry(env).projects;
		assert.equal(after[projects[3]!]?.tailnetPort, null, "p3 lost its slot");
		assert.equal(after[projects[7]!]?.tailnetPort, 8451, "p7 keeps its slot");
		assert.equal(after[extra]?.tailnetPort, 8447);

		// An out-of-range port from the old scheme is not a slot.
		registry.markRunning(projects[3]!, { pid: process.pid, serverPid: null, port: server.port }, env);
		const file = registry.registryFile(env);
		const data = JSON.parse(fs.readFileSync(file, "utf-8"));
		data.projects[projects[3]!].tailnetPort = 9999;
		fs.writeFileSync(file, JSON.stringify(data));
		assert.equal(await registry.allocateTailnetPort(projects[3]!, env), 8451, "reclaims p7 (the only stopped holder)");
	} finally {
		await server.close();
		fs.rmSync(slotHome, { recursive: true, force: true });
	}
});

it("projectList exposes tailnetUrl only while running", async () => {
	const server = await listen();
	const p = path.join(home, "tn-live");
	registry.markRunning(p, { pid: process.pid, serverPid: null, port: server.port });
	registry.markTailnetServed(p, process.pid, "https://host.ts.net:8446");
	assert.equal((await projectList()).find((x) => x.path === p)?.tailnetUrl, "https://host.ts.net:8446");
	await server.close();
	assert.equal((await projectList()).find((x) => x.path === p)?.tailnetUrl, null);
	registry.markStopped(p, process.pid);
});

it("guards: the published tailnet host is allowed with its https Origin, nothing else", () => {
	const host = "box.tail0000.ts.net";
	const tailnet = { host: `${host}:8444`, origin: `https://${host}:8444`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
	assert.equal(projectsRequestAllowed(req("POST", tailnet), true), false, "unpublished: tailnet host rejected");
	process.env.LH_TAILNET_HOST = host;
	try {
		assert.equal(projectsRequestAllowed(req("POST", tailnet), true), true);
		assert.equal(projectsRequestAllowed(req("GET", { host: tailnet.host }), false), true);
		assert.equal(projectsRequestAllowed(req("POST", { ...tailnet, origin: `http://${host}:8444` }), true), false, "plain-http origin");
		assert.equal(projectsRequestAllowed(req("POST", { ...tailnet, host: "evil.test:8444", origin: "https://evil.test:8444" }), true), false, "DNS rebinding still rejected");
		assert.equal(projectsRequestAllowed(req("POST", sameOrigin), true), true, "loopback unchanged");
	} finally {
		delete process.env.LH_TAILNET_HOST;
	}
});
