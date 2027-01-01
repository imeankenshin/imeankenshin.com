import assert from "node:assert/strict";
import test from "node:test";
import { getPostViews, refreshPostViews } from "../src/utils/post-views.ts";

const end = Date.parse("2027-01-01T00:00:00Z");
const data = (rows) => ({ viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: rows }] } });
const row = (requestPath, count) => ({ dimensions: { requestPath }, count });

const day = 86_400_000;

function createStore() {
	const values = new Map();
	return {
		get: (key) => JSON.parse(values.get(key) ?? "null"),
		put(key, value, options) {
			assert.equal(options, undefined);
			values.set(key, value);
		},
	};
}

test("初回は履歴を分割取得し、以後は未集計の期間だけを加算する", async (t) => {
	const store = createStore();
	let cursor = end - 179 * day;
	const request = t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
		assert.equal(init.headers.Authorization, "Bearer secret");
		const { query, variables } = JSON.parse(init.body);
		assert.match(query, /requestHost: "imeankenshin.com"/);
		assert.equal(variables.account, "account");
		assert.equal(Date.parse(variables.start), cursor);
		const until = Date.parse(variables.end);
		assert.ok(until > cursor && until - cursor <= 7 * day);
		cursor = until;
		return Response.json({
			data: data([
				row("/posts/記事", 3),
				row("/posts/%E8%A8%98%E4%BA%8B/", 8),
				row("/posts/other", 1),
				row("/posts/", 20),
				row("/posts/bad%", 1),
				row("/posts/other/sub", 3),
			]),
		});
	});
	const refresh = (time) => refreshPostViews(store, "account", "secret", time);
	await refresh(end);
	assert.equal(cursor, end - 3_600_000);
	const read = t.mock.method(store, "get");
	const views = await getPostViews(store, ["記事", "other", "unknown"]);
	assert.equal(read.mock.callCount(), 1);
	assert.deepEqual(views.get("記事"), { count: 26 * 11, since: "2026-07-06" });
	assert.equal(views.get("other").count, 26);
	assert.equal(views.has("unknown"), false);
	await refresh(end);
	await refresh(end - day);
	assert.equal(request.mock.callCount(), 26);
	await refresh(end + 2 * day);
	assert.equal(cursor, end + 2 * day - 3_600_000);
	assert.deepEqual((await getPostViews(store, ["記事"])).get("記事"), {
		count: 27 * 11,
		since: "2026-07-06",
	});
});

test("途中で失敗しても前回の累計を残し、再試行で二重計上しない", async (t) => {
	const store = createStore();
	const request = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ data: data([row("/posts/test", 1)]) }),
	);
	await refreshPostViews(store, "account", "secret", end);
	request.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }), 27);
	await assert.rejects(refreshPostViews(store, "account", "secret", end + 8 * day));
	assert.equal((await getPostViews(store, ["test"])).get("test").count, 26);
	await refreshPostViews(store, "account", "secret", end + 8 * day);
	assert.equal((await getPostViews(store, ["test"])).get("test").count, 28);
});

test("API エラーや不正な集計値で前回の PV を上書きしない", async (t) => {
	const put = t.mock.fn();
	const request = t.mock.method(globalThis, "fetch");
	for (const response of [
		Response.json({ errors: [{ message: "partial" }], data: data([]) }),
		Response.json({ data: null }),
		Response.json({ data: data([row("/posts/test", -1)]) }),
	]) {
		request.mock.mockImplementation(async () => response);
		await assert.rejects(refreshPostViews({ get: () => null, put }, "account", "secret", end));
	}
	assert.equal(put.mock.callCount(), 0);
});

test("KV が空または読み取れない場合は PV を非表示にする", async () => {
	assert.equal((await getPostViews({ get: () => null }, ["test"])).size, 0);
	assert.equal((await getPostViews({ get: () => Promise.reject(new Error()) }, ["test"])).size, 0);
});
