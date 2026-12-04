import assert from "node:assert/strict";
import test from "node:test";
import {
	fetchXPostSnapshot,
	parseXPostId,
	pollLeaders,
	readXPostSnapshot,
	sizedTwimg,
	toXPostSnapshot,
	FETCH_TIMEOUT_MS,
} from "../src/plugins/x-post/post.ts";
import {
	FETCH_LOCK_TTL_MS,
	FETCH_WAIT_LIMIT_MS,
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

test("long posts use code point offsets and ignore facets that point elsewhere", () => {
	// 「😀」は 1 文字（UTF-16 では 2 単位）。長文のポストの位置は文字単位
	const text = "😀 @someone https://t.co/abc and more words";
	const snapshot = toXPostSnapshot(
		status({
			is_note_tweet: true,
			raw_text: {
				text,
				display_text_range: [0, 42],
				facets: [
					{ type: "mention", indices: [2, 10], original: "someone" },
					{
						type: "url",
						indices: [11, 27],
						original: "https://t.co/abc",
						replacement: "https://example.com/article",
						display: "example.com/article",
					},
					// 短い版の本文の位置。本文の言葉を指していて、画像の URL ではない
					{ type: "media", indices: [28, 37], original: "https://t.co/pic" },
				],
			},
		}),
		FETCHED_AT,
	);
	assert.deepEqual(snapshot?.text, [
		{ text: "😀 " },
		{ text: "@someone", href: "https://x.com/someone" },
		{ text: " " },
		{ text: "example.com/article", href: "https://example.com/article" },
		{ text: " and more words" },
	]);
});

test("ordinary posts may also count positions in code points", () => {
	// FxTwitter の /2/status/1899954694652309701 の raw_text（is_note_tweet: false）
	const text =
		'You can only pick ONE ship for the rest of your time in Star Citizen. What are you choosing?" 🚀💭\n#starcitizen #poll #videogames #spacegames';
	const snapshot = toXPostSnapshot(
		status({
			raw_text: {
				text,
				display_text_range: [0, 139],
				facets: [
					{ type: "hashtag", indices: [97, 109], original: "starcitizen" },
					{ type: "hashtag", indices: [110, 115], original: "poll" },
					{ type: "hashtag", indices: [116, 127], original: "videogames" },
					{ type: "hashtag", indices: [128, 139], original: "spacegames" },
				],
			},
			is_note_tweet: false,
			media: undefined,
		}),
		FETCHED_AT,
	);
	assert.equal(snapshot?.text.map((part) => part.text).join(""), text);
	assert.deepEqual(
		snapshot?.text.filter((part) => part.href).map((part) => part.text),
		["#starcitizen", "#poll", "#videogames", "#spacegames"],
	);
});

test("formatting facets do not hide links, and HTML entities are decoded", () => {
	// 太字（bold）の範囲の中にある URL もリンクにする
	const bold = toXPostSnapshot(
		status({
			raw_text: {
				text: "See https://t.co/abc for details",
				display_text_range: [0, 32],
				facets: [
					{ type: "bold", indices: [0, 32] },
					{
						type: "url",
						indices: [4, 20],
						original: "https://t.co/abc",
						replacement: "https://example.com/",
						display: "example.com",
					},
				],
			},
			media: undefined,
		}),
		FETCHED_AT,
	);
	assert.deepEqual(bold?.text, [
		{ text: "See " },
		{ text: "example.com", href: "https://example.com/" },
		{ text: " for details" },
	]);

	// X は & < > を &amp; &lt; &gt; にして返す。位置はどちらの本文で数えていても読める
	const escaped = "R&amp;D &lt;3 #タグ";
	for (const indices of [
		[14, 17], // &amp; などを戻す前の本文
		[7, 10], // 戻した本文
	]) {
		const snapshot = toXPostSnapshot(
			status({
				raw_text: {
					text: escaped,
					display_text_range: [0, 100],
					facets: [{ type: "hashtag", indices, original: "タグ" }],
				},
				media: undefined,
			}),
			FETCHED_AT,
		);
		assert.deepEqual(snapshot?.text, [
			{ text: "R&D <3 " },
			{ text: "#タグ", href: `https://x.com/hashtag/${encodeURIComponent("タグ")}` },
		]);
	}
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
		media: [
			stored.media[0],
			{ kind: "photo", src: "data:image/png;base64,AA", width: 1, height: 1 },
		],
	});
	assert.deepEqual(tampered?.text, [{ text: "x" }]);
	assert.equal(tampered?.author.avatar, undefined);
	assert.deepEqual(tampered?.media, [stored.media[0]]);
	// 中身が全部落ちる配列は壊れているとみなす（空の配列はそのまま）
	assert.equal(readXPostSnapshot({ ...stored, text: [null] }), null);
	assert.equal(readXPostSnapshot({ ...stored, media: [null] }), null);
	assert.deepEqual(readXPostSnapshot({ ...stored, text: [], media: [] })?.media, []);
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
		fetch: async (_url, init) => {
			fake.calls++;
			const until = clock.now + fake.respondAfter;
			// 取得の上限で打ち切られたら待つのをやめる（テストが終わらなくならないように）
			while (clock.now < until && !init?.signal?.aborted) {
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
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

	// ID・日時・ユーザー名がそろっていても、本文や画像の配列が無ければ壊れている
	const good = toXPostSnapshot(status(), FETCHED_AT);
	const hollow = { ...good, text: null, media: null, url: "https://example.com/" };
	const replaced = await attachXPostSnapshots({ content: [xBlock({ post: hollow })] }, source);
	// 最初の取得で KV に入った正しいコピーに置き換わる
	assert.equal(fx.calls, 1);
	assert.deepEqual(replaced.content[0].post.text, [{ text: "fetch 1" }]);
	assert.equal(replaced.content[0].post.url, POST_URL);
	// KV にも無ければ取り直す
	const { fx: fresh, source: freshSource } = setup();
	const refetched = await attachXPostSnapshots(
		{ content: [xBlock({ post: hollow })] },
		freshSource,
	);
	assert.equal(fresh.calls, 1);
	assert.equal(refetched.content[0].post.url, POST_URL);
});

test("stored snapshots link to the X permalink built from the handle and ID", () => {
	const good = toXPostSnapshot(status(), FETCHED_AT);
	const read = readXPostSnapshot({
		...good,
		url: "https://example.com/",
		replyingTo: "../evil",
		quote: { ...good, url: "https://example.com/quote" },
	});
	assert.equal(read?.url, POST_URL);
	assert.equal(read?.quote?.url, POST_URL);
	assert.equal(read?.replyingTo, undefined);
	assert.equal(readXPostSnapshot({ ...good, id: "abc" }), null);
	assert.equal(readXPostSnapshot({ ...good, author: { screenName: "bad name" } }), null);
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

test("a save waiting on a lock that expires meanwhile takes over the fetch", async () => {
	const { kv, fx, source } = setup();
	// 止まった取得の印が、あと 100ms で古くなる
	await kv.set(`fetching:${POST_ID}`, { at: 100 - FETCH_LOCK_TTL_MS });
	const saved = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(fx.calls, 1);
	assert.equal(saved.content[0].post.id, POST_ID);
	assert.equal(kv.entries.has(`fetching:${POST_ID}`), false);
});

test("a waiter keeps waiting when another save takes over a stale lock near the end of the wait", async () => {
	const { kv, fx, clock, source } = setup();
	// 止まった取得の印が 9 秒後に古くなる。引き継いだ保存の取得には 6 秒かかる
	await kv.set(`fetching:${POST_ID}`, { at: 9000 - FETCH_LOCK_TTL_MS });
	fx.respondAfter = 6000;
	const results = await Promise.all([
		attachXPostSnapshots({ content: [xBlock()] }, source),
		attachXPostSnapshots({ content: [xBlock({ _key: "b" })] }, source),
	]);
	assert.equal(fx.calls, 1);
	assert.ok(clock.now > FETCH_WAIT_MS);
	assert.ok(clock.now <= FETCH_WAIT_LIMIT_MS + 1000);
	assert.deepEqual(
		results.map((result) => result?.content[0].post?.id),
		[POST_ID, POST_ID],
	);
});

test("a waiter that loses the takeover on its last poll waits for the winner's fetch", async () => {
	const { kv, fx, clock, source } = setup();
	// 止まった取得の印が、待つ上限ちょうどに古くなる
	const lock = `fetching:${POST_ID}`;
	await kv.set(lock, { at: FETCH_WAIT_MS - FETCH_LOCK_TTL_MS });
	const compareAndSet = kv.compareAndSet;
	let winner;
	kv.compareAndSet = async (key, expected, value) => {
		if (key === lock && expected !== null && !winner) {
			// 最後の確認で引き継ごうとした直前に、ほかの保存が引き継いだ。その取得は 6 秒後に終わる
			await kv.set(lock, { at: clock.now });
			const finishAt = clock.now + 6000;
			winner = (async () => {
				while (clock.now < finishAt) await new Promise((resolve) => setTimeout(resolve, 1));
				await kv.set(`post:${POST_ID}`, toXPostSnapshot(status(), FETCHED_AT));
				await kv.delete(lock);
			})();
		}
		return compareAndSet.call(kv, key, expected, value);
	};
	const result = await attachXPostSnapshots({ content: [xBlock()] }, source);
	const returnedAt = clock.now;
	// 待たずに戻っていても、ほかの保存の取得を終わらせる（テストが終わらなくならないように）
	clock.now += 6000;
	await winner;
	assert.equal(fx.calls, 0);
	assert.ok(returnedAt <= FETCH_WAIT_LIMIT_MS);
	assert.equal(result?.content[0].post?.id, POST_ID);
});

test("a waiter does not extend its wait or take over late when KV fails during the takeover", async () => {
	const { kv, fx, clock, source } = setup();
	// 止まった取得の印が、待つ上限ちょうどに古くなる。KV は 17 秒まで書き込めない
	await kv.set(`fetching:${POST_ID}`, { at: FETCH_WAIT_MS - FETCH_LOCK_TTL_MS });
	const compareAndSet = kv.compareAndSet;
	kv.compareAndSet = async (key, expected, value) => {
		if (expected !== null && clock.now < 17_000) throw new Error("KV unavailable");
		return compareAndSet.call(kv, key, expected, value);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	// 17 秒後に引き継いで取得すると、hook の制限時間（20 秒）を超える
	assert.equal(fx.calls, 0);
	assert.ok(clock.now < FETCH_WAIT_MS + 1000);
});

test("a fetch started late in the wait gives up within the hook's time budget", async () => {
	const { kv, fx, clock, source } = setup();
	const lock = `fetching:${POST_ID}`;
	await kv.set(lock, { at: 0 });
	const getVersioned = kv.getVersioned;
	let replaced = false;
	kv.getVersioned = async (key) => {
		if (key === lock && !replaced && clock.now >= 9000) {
			// ほかの保存が取得を始めた（待つ時間が延びる）。その印は時計のずれで 17.6 秒に古くなる
			replaced = true;
			await kv.set(lock, { at: 17_600 - FETCH_LOCK_TTL_MS });
		}
		return getVersioned.call(kv, key);
	};
	// 引き継いだ取得は応答しない
	fx.respondAfter = Number.POSITIVE_INFINITY;
	const started = Date.now();
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 1);
	// 取得の上限（8 秒）ではなく、待った時間と合わせて FETCH_WAIT_LIMIT_MS までで打ち切る
	assert.ok(Date.now() - started < 2000);
});

test("a slow KV read does not stretch the wait past the time limit", async () => {
	const { kv, fx, clock, source } = setup();
	await kv.set(`fetching:${POST_ID}`, { at: 0 });
	const getVersioned = kv.getVersioned;
	let slowed = false;
	kv.getVersioned = async (key) => {
		// 最初に印を読むのに 11 秒かかった
		if (!slowed) {
			slowed = true;
			clock.now += 11_000;
		}
		return getVersioned.call(kv, key);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 0);
	assert.ok(clock.now <= FETCH_WAIT_LIMIT_MS + 250);
});

test("KV operations that never settle are cut off within the time limit", async () => {
	const { kv, fx, clock, source, failures } = setup();
	kv.get = async () => {
		// KV を読むのが遅く、時間が 0.1 秒しか残っていない。その後の印の読み取りは応答しない
		clock.now = FETCH_WAIT_LIMIT_MS - 100;
		return null;
	};
	kv.getVersioned = () => new Promise(() => {});
	// 取得も応答しない
	fx.respondAfter = Number.POSITIVE_INFINITY;
	const started = Date.now();
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	// 印の読み取りは SOURCE_TIME_LIMIT_MS で、取得は FETCH_WAIT_LIMIT_MS で打ち切る（8 秒待たない）
	assert.ok(Date.now() - started < 3000);
	assert.deepEqual(failures, [POST_ID]);
});

test("a save with no time left does not take the fetch lock", async () => {
	const { kv, fx, clock, source } = setup();
	const get = kv.get;
	kv.get = async (key) => {
		// KV を読むのに 18.95 秒かかった
		kv.get = get;
		clock.now += 18_950;
		return get.call(kv, key);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 0);
	assert.equal(await kv.get(`fetching:${POST_ID}`), null);
});

test("a lock written after its save gave up expires with that save's time limit", async () => {
	const { kv, fx, clock, source } = setup();
	const get = kv.get;
	kv.get = async (key) => {
		// KV を読むのが遅く、印を付けるときには 0.1 秒しか残っていない
		kv.get = get;
		clock.now = FETCH_WAIT_LIMIT_MS - 100;
		return get.call(kv, key);
	};
	const compareAndSet = kv.compareAndSet;
	kv.compareAndSet = async (key, expected, value) => {
		// 印の書き込みは反映されたが、応答が返ってこない
		kv.compareAndSet = compareAndSet;
		await compareAndSet.call(kv, key, expected, value);
		return new Promise(() => {});
	};
	fx.fail = true;
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.ok(await kv.get(`fetching:${POST_ID}`));

	// 次の保存は、外されなかった印を待たずに取得する
	fx.fail = false;
	clock.now = FETCH_WAIT_LIMIT_MS + 1000;
	const saved = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(saved.content[0].post.id, POST_ID);
	assert.equal(clock.now, FETCH_WAIT_LIMIT_MS + 1000);
});

test("a fetch that finishes after another save cached the post does not overwrite it", async () => {
	const { kv, fx } = setup();
	const source = createXPostSnapshotSource(kv, async (...args) => {
		// 取得している間に、印を引き継いだほかの保存が先に KV に置いた
		await kv.set(
			`post:${POST_ID}`,
			toXPostSnapshot(status({ raw_text: rawText("winner") }), FETCHED_AT),
		);
		return fx.fetch(...args);
	});
	const saved = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(fx.calls, 1);
	// 後から終わった取得の結果ではなく、先に置かれたものを使い、KV も上書きしない
	assert.deepEqual(saved.content[0].post.text, [{ text: "winner" }]);
	assert.deepEqual((await kv.get(`post:${POST_ID}`)).text, [{ text: "winner" }]);
});

test("a waiter does not refetch when another save took over the stale lock and failed", async () => {
	const { kv, fx, source } = setup();
	// 止まった取得の印が、あと 300ms で古くなる
	await kv.set(`fetching:${POST_ID}`, { at: 300 - FETCH_LOCK_TTL_MS });
	const compareAndSet = kv.compareAndSet;
	kv.compareAndSet = async (key, expected, value) => {
		if (expected !== null) {
			// 待っている保存が古い印を引き継ぐ直前に、ほかの保存が引き継いで失敗し、印を消した
			kv.compareAndSet = compareAndSet;
			await kv.set(key, { at: 0 });
			await kv.delete(key);
		}
		return compareAndSet.call(kv, key, expected, value);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 0);
});

test("concurrent saves do not retry a fetch that just failed", async () => {
	const { fx, source } = setup();
	fx.fail = true;
	fx.respondAfter = 1000;
	const results = await Promise.all([
		attachXPostSnapshots({ content: [xBlock()] }, source),
		attachXPostSnapshots({ content: [xBlock({ _key: "b" })] }, source),
	]);
	assert.equal(fx.calls, 1);
	assert.deepEqual(results, [undefined, undefined]);
});

test("failed fetches leave the URL only and are retried on the next save", async () => {
	const { fx, clock, source, failures } = setup();
	fx.fail = true;
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.deepEqual(failures, [POST_ID]);

	fx.fail = false;
	// 失敗した後に始まった保存は、すぐでも取り直す
	clock.now += 1000;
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

test("a save that starts in the same millisecond as an earlier failure still retries", async () => {
	// 時計を進めない（Workers の Date.now() は入出力の間しか進まない）
	const { fx, source } = setup();
	fx.fail = true;
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	fx.fail = false;
	const retried = await attachXPostSnapshots({ content: [xBlock()] }, source);
	assert.equal(fx.calls, 2);
	assert.equal(retried.content[0].post.id, POST_ID);
});

test("a waiter does not retry a fetch that failed in the same millisecond it started", async () => {
	const { kv, fx, source } = setup();
	await kv.set(`fetching:${POST_ID}`, { at: 0 });
	const getVersioned = kv.getVersioned;
	let calls = 0;
	kv.getVersioned = async (key) => {
		// 待ち始めた後、同じ時刻のままほかの保存の取得が失敗した
		if (++calls === 2) await kv.set(key, { at: 0, failed: true });
		return getVersioned.call(kv, key);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 0);
});

test("a waiter does not retry a fetch that failed while it was waiting", async () => {
	const { kv, fx, clock, source } = setup();
	await kv.set(`fetching:${POST_ID}`, { at: 0 });
	const getVersioned = kv.getVersioned;
	let calls = 0;
	kv.getVersioned = async (key) => {
		if (++calls === 2) {
			// 待っている間にほかの保存の取得が失敗し、待っている保存が戻るのが遅れた
			await kv.set(key, { at: clock.now, failed: true });
			clock.now += 5500;
		}
		return getVersioned.call(kv, key);
	};
	assert.equal(await attachXPostSnapshots({ content: [xBlock()] }, source), undefined);
	assert.equal(fx.calls, 0);
});

test("a display range outside the text shows the whole text", () => {
	const snapshot = toXPostSnapshot(
		status({ raw_text: { text: "Hello", display_text_range: [99, 100], facets: [] } }),
		FETCHED_AT,
	);
	assert.deepEqual(snapshot?.text, [{ text: "Hello" }]);
});

test("the display range uses the offsets most facets agree on", () => {
	// FxTwitter の /2/status/2127815345650221325 を縮めたもの。&amp; より前のメンションはどの数え方でも合い、
	// 後ろの URL と画像は &amp; を戻す前の数え方でだけ合う
	const raw = "Hi @a @b @c &amp; app https://t.co/aaa https://t.co/bbb";
	const snapshot = toXPostSnapshot(
		status({
			raw_text: {
				text: raw,
				display_text_range: [0, 38],
				facets: [
					{ type: "mention", indices: [3, 5], original: "a" },
					{ type: "mention", indices: [6, 8], original: "b" },
					{ type: "mention", indices: [9, 11], original: "c" },
					{
						type: "url",
						indices: [22, 38],
						original: "https://t.co/aaa",
						replacement: "https://example.com/",
						display: "example.com",
					},
					{ type: "media", indices: [39, 55], original: "https://t.co/bbb", id: "9" },
				],
			},
			media: undefined,
		}),
		FETCHED_AT,
	);
	// 表示範囲の終わりを &amp; を戻した後の数え方で読むと、画像の URL の頭（" htt"）が残る
	assert.equal(snapshot?.text.at(-1)?.href, "https://example.com/");
	assert.equal(snapshot?.text.map((part) => part.text).join(""), "Hi @a @b @c & app example.com");
});

test("media attached from another post link to that post", () => {
	const other = "https://x.com/someone/status/123/photo/1";
	const snapshot = toXPostSnapshot(
		status({
			raw_text: {
				text: "look https://t.co/pic",
				display_text_range: [0, 4],
				facets: [
					{
						type: "media",
						indices: [5, 21],
						original: "https://t.co/pic",
						id: "m1",
						replacement: other,
					},
				],
			},
			media: {
				all: [
					{
						type: "photo",
						id: "m1",
						url: "https://pbs.twimg.com/media/A.jpg",
						width: 4,
						height: 3,
					},
				],
			},
		}),
		FETCHED_AT,
	);
	assert.equal(snapshot?.media[0]?.href, other);
	assert.equal(readXPostSnapshot(JSON.parse(JSON.stringify(snapshot)))?.media[0]?.href, other);
	// このポストの画像や、X 以外を指すものは使わない
	const own = { ...snapshot.media[0], href: `${POST_URL}/photo/1` };
	const foreign = { ...snapshot.media[0], href: "https://example.com/status/123" };
	assert.equal(readXPostSnapshot({ ...snapshot, media: [own] })?.media[0]?.href, undefined);
	assert.equal(readXPostSnapshot({ ...snapshot, media: [foreign] })?.media[0]?.href, undefined);
});

test("article-only posts show the article as a card", () => {
	// FxTwitter の /2/status/2069465879696576844 を縮めたもの。本文は記事の短縮 URL だけ
	const snapshot = toXPostSnapshot(
		status({
			raw_text: { text: "https://t.co/CGIef5lIBI", display_text_range: [0, 23], facets: [] },
			media: undefined,
			article: {
				id: "2069463677733142528",
				title: "Introducing Engram",
				cover_media: { media_info: { original_img_url: "https://pbs.twimg.com/media/X.jpg" } },
			},
		}),
		FETCHED_AT,
	);
	assert.deepEqual(snapshot?.text, []);
	assert.deepEqual(snapshot?.card, {
		url: "https://x.com/i/article/2069463677733142528",
		title: "Introducing Engram",
		domain: "x.com",
		image: "https://pbs.twimg.com/media/X.jpg",
	});
});

test("polls keep the results captured at save time", () => {
	// FxTwitter の /2/status/1604617643973124097 の poll
	const poll = {
		ends_at: "2022-12-19T11:20:32Z",
		time_left_en: "Final results",
		total_votes: 17502391,
		choices: [
			{ label: "Yes", count: 10063044, percentage: 57.5 },
			{ label: "No", count: 7439347, percentage: 42.5 },
		],
	};
	const snapshot = toXPostSnapshot(status({ poll }), FETCHED_AT);
	const expected = {
		choices: [
			{ label: "Yes", percentage: 57.5, count: 10063044 },
			{ label: "No", percentage: 42.5, count: 7439347 },
		],
		totalVotes: 17502391,
		endsAt: "2022-12-19T11:20:32.000Z",
		final: true,
	};
	assert.deepEqual(snapshot?.poll, expected);
	assert.deepEqual(readXPostSnapshot(JSON.parse(JSON.stringify(snapshot)))?.poll, expected);

	// 選択肢が欠けたり数が合わなかったりする投票は出さない（ポストは残す）
	for (const broken of [
		{ ...poll, choices: [...poll.choices, { label: "", percentage: 0 }] },
		{ ...poll, choices: [poll.choices[0]] },
		{ ...poll, total_votes: -1 },
		{ ...poll, choices: [{ label: "Yes", percentage: 120 }, poll.choices[1]] },
	]) {
		const converted = toXPostSnapshot(status({ poll: broken }), FETCHED_AT);
		assert.ok(converted);
		assert.equal(converted.poll, undefined);
	}
	assert.equal(toXPostSnapshot(status(), FETCHED_AT)?.poll, undefined);

	// 締め切り前に読んだ票は、取得したのが締め切り後でも最終結果ではない
	const interim = toXPostSnapshot(
		status({ poll: { ...poll, time_left_en: "1 minute left" } }),
		new Date("2023-01-01T00:00:00Z"),
	);
	assert.equal(interim?.poll?.final, undefined);
	// FxTwitter は残りの秒を切り捨てて "Final results" と答えるので、締め切り直後の取得は最終結果にしない
	const justClosed = toXPostSnapshot(status({ poll }), new Date("2022-12-19T11:21:02Z"));
	assert.equal(justClosed?.poll?.final, undefined);
	assert.equal(readXPostSnapshot(JSON.parse(JSON.stringify(interim)))?.poll?.final, undefined);
});

const poll = (choices) => ({ choices, totalVotes: 0 });
// 票数の無い（以前に保存した）2 択の投票
const oldPoll = (a, b) =>
	poll([
		{ label: "A", percentage: a },
		{ label: "B", percentage: b },
	]);

test("the leading poll choice comes from vote counts, not rounded percentages", () => {
	// 1,001 票と 1,000 票は、どちらも 50% に丸められる
	assert.deepEqual(
		[
			...pollLeaders(
				poll([
					{ label: "A", percentage: 50, count: 1000 },
					{ label: "B", percentage: 50, count: 1001 },
				]),
			),
		],
		[1],
	);
	// 票数が同じなら両方
	assert.deepEqual(
		[
			...pollLeaders(
				poll([
					{ label: "A", percentage: 50, count: 7 },
					{ label: "B", percentage: 50, count: 7 },
				]),
			),
		],
		[0, 1],
	);
	// 票数の無い投票は、割合が並べば選ばない
	assert.deepEqual([...pollLeaders(oldPoll(50, 50))], []);
	assert.deepEqual([...pollLeaders(oldPoll(42.5, 57.5))], [1]);
	// 票が無ければ選ばない
	assert.deepEqual(
		[
			...pollLeaders(
				poll([
					{ label: "A", percentage: 0, count: 0 },
					{ label: "B", percentage: 0, count: 0 },
				]),
			),
		],
		[],
	);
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
