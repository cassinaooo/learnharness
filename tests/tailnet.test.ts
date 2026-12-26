import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
	configuredTailnetHost,
	mergeServicePolicy,
	parseTailnetStatus,
	SETUP_HINT,
	TAILNET_GRANT,
	tailnetUrl,
	type TailnetPolicy,
} from "../src/store/tailnet.ts";
import { addressedRequestOrigin } from "../src/server/request-origin.ts";
import { claudeCodeInstallationResponse } from "../src/server/claude-code.ts";

const HOST = "learn.tail0000.ts.net";
const hosting = { "service-host": [{ "svc:other-app": ["100.1.1.1"], "svc:learn": ["100.2.2.2"] }] };
const status = (over: Record<string, unknown> = {}) =>
	JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "tail0000.ts.net", Self: { CapMap: hosting }, ...over });

afterEach(() => {
	delete process.env.LH_TAILNET_HOST;
});

it("parseTailnetStatus: running + approved svc:learn host → the service host", () => {
	assert.deepEqual(parseTailnetStatus(status()), { host: HOST, reason: null });
	assert.deepEqual(parseTailnetStatus(status({ MagicDNSSuffix: "Tail0000.ts.net." })), { host: HOST, reason: null });
});

it("parseTailnetStatus: every missing precondition is a reason, never a host", () => {
	for (const json of [
		"{nope",
		status({ BackendState: "Stopped" }),
		status({ BackendState: "NeedsLogin" }),
		status({ MagicDNSSuffix: "" }),
		status({ Self: null }),
		status({ Self: { CapMap: {} } }),
		status({ Self: { CapMap: { "service-host": [{ "svc:other-app": [] }] } } }),
		status({ Self: { CapMap: { "services/learn": [{}] } } }),
	]) {
		const result = parseTailnetStatus(json);
		assert.equal(result.host, null, json);
		assert.ok(result.reason, json);
	}
	assert.equal(parseTailnetStatus(status({ Self: { CapMap: {} } })).reason, SETUP_HINT, "a visible-but-unapproved service is not hosting");
});

it("configuredTailnetHost / tailnetUrl (443 has no port)", () => {
	assert.equal(configuredTailnetHost({}), null);
	assert.equal(configuredTailnetHost({ LH_TAILNET_HOST: "  " }), null);
	assert.equal(configuredTailnetHost({ LH_TAILNET_HOST: "Learn.Tail0000.ts.net" }), HOST);
	assert.equal(tailnetUrl(HOST, 443), `https://${HOST}`);
	assert.equal(tailnetUrl(HOST, 8444), `https://${HOST}:8444`);
});

it("mergeServicePolicy adds the approver + grant once and touches nothing else", () => {
	const original: TailnetPolicy = {
		tagOwners: { "tag:server": ["autogroup:admin"] },
		autoApprovers: { services: { "svc:other-app": ["tag:server"] }, routes: { "10.0.0.0/8": ["tag:server"] } },
		grants: [{ src: ["*"], dst: ["*"], ip: ["*"] }],
	};
	const first = mergeServicePolicy(original);
	assert.equal(first.changed, true);
	assert.deepEqual(first.policy.autoApprovers?.services, { "svc:other-app": ["tag:server"], "svc:learn": ["tag:server"] });
	assert.deepEqual(first.policy.autoApprovers?.routes, { "10.0.0.0/8": ["tag:server"] });
	assert.deepEqual(first.policy.grants, [{ src: ["*"], dst: ["*"], ip: ["*"] }, { ...TAILNET_GRANT }]);
	assert.deepEqual(first.policy.tagOwners, original.tagOwners);
	assert.equal(original.grants?.length, 1, "input not mutated");

	const second = mergeServicePolicy(first.policy);
	assert.equal(second.changed, false, "idempotent");
	assert.deepEqual(second.policy, first.policy);

	const reordered = mergeServicePolicy({
		autoApprovers: { services: { "svc:learn": ["tag:other", "tag:server"] } },
		grants: [{ ip: [...TAILNET_GRANT.ip].reverse(), dst: ["svc:learn"], src: ["autogroup:member"] }],
	});
	assert.equal(reordered.changed, false, "existing equivalent entries are recognised");
	assert.equal(mergeServicePolicy({}).changed, true, "empty policy gets both entries");
});

const req = (host: string, headers: Record<string, string> = {}) =>
	new Request("http://127.0.0.1:4000/x", { headers: { host, ...headers } });

it("addressedRequestOrigin: tailnet Host → https; everything else unchanged", () => {
	const env = { LH_TAILNET_HOST: HOST };
	assert.equal(addressedRequestOrigin(req(`${HOST}:8444`), env), `https://${HOST}:8444`);
	assert.equal(addressedRequestOrigin(req(HOST), env), `https://${HOST}`);
	assert.equal(addressedRequestOrigin(req(`${HOST}:443`), env), `https://${HOST}`, "default port normalised");
	assert.equal(addressedRequestOrigin(req("127.0.0.1:4000"), env), "http://127.0.0.1:4000");
	assert.equal(addressedRequestOrigin(req(`${HOST}:8444`), {}), `http://${HOST}:8444`, "unpublished: no https upgrade");
	assert.equal(addressedRequestOrigin(req("evil.test", { "x-forwarded-proto": "https" }), env), "http://evil.test", "forwarded headers never trusted");
});

it("same-origin guards accept the published tailnet host with its https Origin", async () => {
	process.env.LH_TAILNET_HOST = HOST;
	const probe = async () => ({ state: "not-found" as const, version: null, minimumVersion: "0" });
	const call = (origin: string) =>
		claudeCodeInstallationResponse(req(HOST, { origin, "x-learnharness-claude-code": "1" }), probe, () => true);
	assert.equal((await call(`https://${HOST}`)).status, 200);
	assert.equal((await call(`http://${HOST}`)).status, 403);
	assert.equal((await call("https://evil.test")).status, 403);
});
