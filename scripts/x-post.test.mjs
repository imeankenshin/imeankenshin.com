import assert from "node:assert/strict";
import test from "node:test";
import {
	fetchXPostSnapshot,
	parseXPostId,
	readXPostSnapshot,
	sizedTwimg,
	toXPostSnapshot,
	FETCH_TIMEOUT_MS,
} from "../src/plugins/x-post/post.ts";
import {
	FETCH_LOCK_TTL_MS,
	FETCH_WAIT_MS,
	attachXPostSnapshots,
	createXPostSnapshotSource,
} from "../src/plugins/x-post/save.ts";

const FETCHED_AT = new Date("2026-12-04T00:00:00Z");

// FxTwitter の API（/2/status/:id）の status を、使う項目だけに縮めたもの
function status(overrides = {}) {
	return {
		type: "status",
		id: "2128755917852479902",
		url: "https://x.com/nhk_news/status/2128755917852479902",
		text: "ignored",
		raw_text: {
			// 「😀」はサロゲートペアで 2 単位。位置は UTF-16 の添字
			text: "😀 こんにちは @someone https://t.co/abc #タグ https://t.co/pic",
			display_text_range: [0, 38],
			facets: [
				{ type: "mention", indices: [9, 17], original: "someone", id: "1" },
				{
					type: "url",
					indices: [18, 34],
					original: "https://t.co/abc",
					replacement: "https://example.com/article",
					display: "example.com/article",
				},
				{ type: "hashtag", indices: [35, 38], original: "タグ" },
				{ type: "media", indices: [39, 55], original: "https://t.co/pic", id: "9" },
			],
		},
		author: {
			screen_name: "nhk_news",
			name: "NHKニュース",
			avatar_url: "https://pbs.twimg.com/profile_images/1/a_200x200.jpg",
			verification: { verified: true },
		},
		created_at: "Fri Dec 04 01:02:03 +0000 2026",
		created_timestamp: 1796346123,
		lang: "ja",
		replying_to: null,
		media: {
			all: [
				{
					type: "photo",
					url: "https://pbs.twimg.com/media/ABC.jpg?name=orig",
					width: 800,
					height: 600,
					altText: "説明",
				},
				{
					type: "video",
					url: "https://video.twimg.com/a.mp4",
					thumbnail_url: "https://pbs.twimg.com/media/THUMB.jpg",
					width: 1920,
					height: 1080,
				},
				{ type: "photo", url: "javascript:alert(1)", width: 1, height: 1 },
			],
		},
		...overrides,
	};
}

test("post IDs come from X, Twitter, and FxTwitter-style URLs", () => {
	assert.equal(parseXPostId("https://x.com/jack/status/20"), "20");
	assert.equal(parseXPostId(" https://twitter.com/jack/status/20?s=20 "), "20");
	assert.equal(parseXPostId("https://mobile.twitter.com/jack/status/20/photo/1"), "20");
	assert.equal(parseXPostId("https://fxtwitter.com/jack/status/20"), "20");
	assert.equal(parseXPostId("https://x.com/i/web/status/20"), "20");
	assert.equal(parseXPostId("https://x.com/i/status/20"), "20");
	assert.equal(parseXPostId("https://x.com/jack"), null);
	assert.equal(parseXPostId("https://example.com/jack/status/20"), null);
	assert.equal(parseXPostId("https://x.com.evil.example/jack/status/20"), null);
	assert.equal(parseXPostId("javascript://x.com/jack/status/20"), null);
	assert.equal(parseXPostId(undefined), null);
});

test("converts the FxTwitter status into a snapshot", () => {
	const snapshot = toXPostSnapshot(status(), FETCHED_AT);
	assert.deepEqual(snapshot, {
		id: "2128755917852479902",
		url: "https://x.com/nhk_news/status/2128755917852479902",
		author: {
			name: "NHKニュース",
			screenName: "nhk_news",
			avatar: "https://pbs.twimg.com/profile_images/1/a_200x200.jpg",
			verified: true,
		},
		text: [
			{ text: "😀 こんにちは " },
			{ text: "@someone", href: "https://x.com/someone" },
			{ text: " " },
			{ text: "example.com/article", href: "https://example.com/article" },
			{ text: " " },
			{ text: "#タグ", href: "https://x.com/hashtag/%E3%82%BF%E3%82%B0" },
		],
		createdAt: "2026-12-04T01:02:03.000Z",
		media: [
			{
				kind: "photo",
				src: "https://pbs.twimg.com/media/ABC.jpg?name=orig",
				width: 800,
				height: 600,
				alt: "説明",
			},
			{ kind: "video", src: "https://pbs.twimg.com/media/THUMB.jpg", width: 1920, height: 1080 },
		],
		lang: "ja",
		fetchedAt: "2026-12-04T00:00:00.000Z",
	});
});

test("drops the trailing link that became a link card, and keeps quotes and replies", () => {
	const snapshot = toXPostSnapshot(
		status({
			raw_text: {
				text: "記事です https://t.co/abc",
				display_text_range: [0, 21],
				facets: [
					{
						type: "url",
						indices: [5, 21],
						original: "https://t.co/abc",
						replacement: "https://example.com/a",
						display: "example.com/a",
					},
				],
			},
			media: {},
			card: { url: "https://example.com/a", title: "記事", domain: "example.com" },
			replying_to: { screen_name: "someone", status: "1" },
			lang: "zxx",
			quote: status({ id: "1", author: { screen_name: "other", name: "Other" }, quote: undefined }),
		}),
		FETCHED_AT,
	);
	assert.deepEqual(snapshot?.text, [{ text: "記事です" }]);
	assert.deepEqual(snapshot?.card, {
		url: "https://example.com/a",
		title: "記事",
		domain: "example.com",
	});
	assert.equal(snapshot?.replyingTo, "someone");
	assert.equal(snapshot?.lang, undefined);
	assert.equal(snapshot?.quote?.id, "1");
	assert.equal(snapshot?.quote?.url, "https://x.com/other/status/1");
	assert.equal(snapshot?.quote?.quote, undefined);
});

test("unavailable quotes and malformed statuses are left out", () => {
	const snapshot = toXPostSnapshot(
		status({ quote: { type: "tombstone", reason: "deleted", message: "deleted" } }),
		FETCHED_AT,
	);
	assert.equal(snapshot?.quote, undefined);
	assert.equal(toXPostSnapshot(null), null);
	assert.equal(toXPostSnapshot(status({ id: "abc" })), null);
	assert.equal(toXPostSnapshot(status({ author: { screen_name: "bad name" } })), null);
});

test("stored snapshots are read back with unsafe URLs removed", () => {
	const stored = toXPostSnapshot(status(), FETCHED_AT);
	assert.deepEqual(readXPostSnapshot(JSON.parse(JSON.stringify(stored))), stored);

	const tampered = readXPostSnapshot({
		...stored,
		text: [{ text: "x", href: "javascript:alert(1)" }],
		author: { ...stored.author, avatar: "javascript:alert(1)" },
		media: [{ kind: "photo", src: "data:image/png;base64,AA", width: 1, height: 1 }],
	});
	assert.deepEqual(tampered?.text, [{ text: "x" }]);
	assert.equal(tampered?.author.avatar, undefined);
	assert.deepEqual(tampered?.media, []);
	assert.equal(readXPostSnapshot({ id: "1" }), null);
	assert.equal(readXPostSnapshot("nope"), null);
});

test("fetches the v2 status endpoint and ignores failures", async () => {
	const requested = [];
	const ok = await fetchXPostSnapshot("2128755917852479902", async (url, init) => {
		requested.push(url);
		// User-Agent が無いと FxTwitter は 401 を返す
		assert.ok(new Headers(init?.headers).get("User-Agent"));
		return Response.json({ code: 200, status: status() });
	});
	assert.deepEqual(requested, ["https://api.fxtwitter.com/2/status/2128755917852479902"]);
	assert.equal(ok?.id, "2128755917852479902");

	assert.equal(
		await fetchXPostSnapshot("1", async () => Response.json({ code: 404 }, { status: 404 })),
		null,
	);
	// 別のポストが返ってきたら使わない
	assert.equal(
		await fetchXPostSnapshot("1", async () => Response.json({ status: status() })),
		null,
	);
	assert.equal(
		await fetchXPostSnapshot("1", async () => {
			throw new Error("offline");
		}),
		null,
	);
});

// EmDash の ctx.kv と同じ振る舞いのメモリ上の KV
function memoryKV() {
	const entries = new Map();
	let revision = 0;
	return {
		entries,
		async get(key) {
			return entries.get(key)?.value ?? null;
		},
		async getVersioned(key) {
			return entries.get(key) ?? null;
		},
		async compareAndSet(key, expected, value) {
			if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
			const next = { value: structuredClone(value), revision: String(++revision) };
			entries.set(key, next);
			return { applied: true, revision: next.revision };
		},
		async compareAndDelete(key, expected) {
			if (entries.get(key)?.revision !== expected) return { applied: false };
			entries.delete(key);
			return { applied: true };
		},
		async set(key, value) {
			entries.set(key, { value: structuredClone(value), revision: String(++revision) });
		},
		async delete(key) {
			return entries.delete(key);
		},
	};
}

const POST_ID = "2128755917852479902";
const POST_URL = `https://x.com/nhk_news/status/${POST_ID}`;

const rawText = (text) => ({ text, display_text_range: [0, text.length], facets: [] });

/**
 * FxTwitter の代わり。呼ばれた回数を数える。
 * respondAfter を入れると、その時間（setup の時計）が経つまで応答しない
 */
function fakeFxTwitter(clock) {
	const fake = {
		calls: 0,
		fail: false,
		respondAfter: 0,
		fetch: async () => {
			fake.calls++;
			const until = clock.now + fake.respondAfter;
			while (clock.now < until) await new Promise((resolve) => setTimeout(resolve, 1));
			return fake.fail
				? Response.json({ code: 404 }, { status: 404 })
				: Response.json({ status: status({ raw_text: rawText(`fetch ${fake.calls}`) }) });
		},
	};
	return fake;
}

function setup() {
	const kv = memoryKV();
	const clock = { now: 0 };
	const fx = fakeFxTwitter(clock);
	const failures = [];
	const source = createXPostSnapshotSource(kv, fx.fetch, {
		now: () => clock.now,
		// 待つ時間だけ時計を進め、実際には 1ms だけ待つ（ほかの保存の取得が進むように）
		sleep: async (ms) => {
			clock.now += ms;
			await new Promise((resolve) => setTimeout(resolve, 1));
		},
		onFetchFailure: (id) => failures.push(id),
	});
	return { kv, fx, clock, source, failures };
}

const xBlock = (fields = {}) => ({ _type: "xPost", _key: "a", id: POST_URL, ...fields });

test("snapshots are fetched once per post, even across saves and repeated blocks", async () => {
	const { kv, fx, source } = setup();
	const paragraph = { _type: "block", _key: "p", children: [] };
	const saved = await attachXPostSnapshots(
		{ title: "t", content: [paragraph, xBlock(), xBlock({ _key: "b" })] },
		source,
	);
	assert.equal(fx.calls, 1);
	assert.equal(saved.title, "t");
	assert.deepEqual(saved.content[0], paragraph);
	assert.equal(saved.content[1].post.id, POST_ID);
	assert.equal(saved.content[2].post.id, POST_ID);
	assert.ok(kv.entries.has(`post:${POST_ID}`));

	// 既に持っていれば何もしない（キーの順序が違っても）
	const reordered = { content: [{ post: saved.content[1].post, ...xBlock() }] };
	assert.equal(await attachXPostSnapshots(reordered, source), undefined);
	// エディタが post を持たずに保存しても、KV から戻す
	const restored = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(restored.content[0].post.id, POST_ID);
	assert.equal(fx.calls, 1);
	// Xのポストが無い本文には触らない
	assert.equal(await attachXPostSnapshots({ content: [paragraph] }, source), undefined);
});

test("a block's own snapshot wins over the KV copy", async () => {
	const { kv, fx, source } = setup();
	const own = toXPostSnapshot(status({ raw_text: rawText("own") }), FETCHED_AT);
	await kv.set(`post:${POST_ID}`, toXPostSnapshot(status({ raw_text: rawText("kv") })));
	assert.equal(await attachXPostSnapshots({ content: [xBlock({ post: own })] }, source), undefined);
	assert.equal(fx.calls, 0);
});

test("a malformed stored snapshot is replaced", async () => {
	const { fx, source } = setup();
	const saved = await attachXPostSnapshots(
		{ content: [xBlock({ post: { id: POST_ID } })] },
		source,
	);
	assert.equal(fx.calls, 1);
	assert.equal(saved.content[0].post.author.screenName, "nhk_news");
});

test("concurrent saves share one fetch, even when it is slow", async () => {
	const { fx, source } = setup();
	// 取得の上限ぎりぎりまでかかっても、待っている保存はその結果を使う
	fx.respondAfter = FETCH_WAIT_MS - 1000;
	const [a, b] = await Promise.all([
		attachXPostSnapshots({ content: [xBlock()] }, source),
		attachXPostSnapshots({ content: [xBlock({ _key: "b" })] }, source),
	]);
	assert.equal(fx.calls, 1);
	assert.equal(a.content[0].post.id, POST_ID);
	assert.equal(b.content[0].post.id, POST_ID);
});

test("a stale fetch lock does not block fetching forever", async () => {
	const { kv, fx, source } = setup();
	await kv.set(`fetching:${POST_ID}`, { at: -FETCH_LOCK_TTL_MS });
	const saved = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(fx.calls, 1);
	assert.equal(saved.content[0].post.id, POST_ID);
	assert.equal(kv.entries.has(`fetching:${POST_ID}`), false);
});

test("failed fetches leave the URL only and are retried on the next save", async () => {
	const { fx, source, failures } = setup();
	fx.fail = true;
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.deepEqual(failures, [POST_ID]);

	fx.fail = false;
	const retried = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(fx.calls, 2);
	assert.equal(retried.content[0].post.id, POST_ID);

	// URL を別のポストに変えて取れなければ、古いスナップショットを外す
	fx.fail = true;
	const changed = await attachXPostSnapshots(
		{ content: [{ ...retried.content[0], id: "https://x.com/a/status/1" }] },
		source,
	);
	assert.deepEqual(changed.content[0], {
		_type: "xPost",
		_key: "a",
		id: "https://x.com/a/status/1",
	});
});

test("fetches give up after the timeout even if the request never settles", async () => {
	let signal;
	const never = (_url, init) => {
		signal = init.signal;
		return new Promise(() => {});
	};
	const started = Date.now();
	assert.equal(await fetchXPostSnapshot(POST_ID, never, 50), null);
	assert.ok(Date.now() - started < 1000);
	assert.equal(signal.aborted, true);
	// 待ち時間の計算の前提：ほかの保存は、取得の上限より長く待つ
	assert.ok(FETCH_WAIT_MS > FETCH_TIMEOUT_MS);
});

test("X images are requested at the displayed size", () => {
	assert.equal(
		sizedTwimg("https://pbs.twimg.com/media/ABC.jpg?name=orig", "small"),
		"https://pbs.twimg.com/media/ABC?format=jpg&name=small",
	);
	assert.equal(
		sizedTwimg("https://pbs.twimg.com/media/ABC?format=png&name=large", "medium"),
		"https://pbs.twimg.com/media/ABC?format=png&name=medium",
	);
	assert.equal(
		sizedTwimg("https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/A.jpg", "small"),
		"https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/A.jpg",
	);
});
