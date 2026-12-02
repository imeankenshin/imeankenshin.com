import assert from "node:assert/strict";
import test from "node:test";
import { toLinkDisplay } from "../src/plugins/link-card/display.ts";
import {
	LINK_PREVIEW_USER_AGENT,
	getLinkMetadata,
	parseHttpUrl,
	parseLinkMetadata,
} from "../src/utils/link-metadata.ts";

test("only http(s) URLs are accepted", () => {
	assert.equal(parseHttpUrl(" https://example.com ")?.href, "https://example.com/");
	assert.equal(parseHttpUrl("/a.png", "https://example.com/b/")?.href, "https://example.com/a.png");
	assert.equal(parseHttpUrl("javascript:alert(1)"), null);
	assert.equal(parseHttpUrl("example.com"), null);
	assert.equal(parseHttpUrl(""), null);
	assert.equal(parseHttpUrl(undefined), null);
});

test("unknown display values fall back to the plain URL", () => {
	assert.equal(toLinkDisplay("mention"), "mention");
	assert.equal(toLinkDisplay("bookmark"), "bookmark");
	assert.equal(toLinkDisplay("card"), "url");
	assert.equal(toLinkDisplay(undefined), "url");
	assert.equal(toLinkDisplay("toString"), "url");
});

test("prefers Open Graph values and resolves relative URLs", () => {
	const metadata = parseLinkMetadata(
		`<html><head>
			<!-- <meta property="og:title" content="コメントの中"> -->
			<title>ページの
				タイトル</title>
			<meta name="description" content="ふつうの説明">
			<meta content="OG の説明 &amp; &#x3042;" property="og:description">
			<meta property='og:title' content='大村健心のホームページへようこそ！'>
			<meta property="og:image" content="/og.png?a=1&amp;b=2">
			<link rel="apple-touch-icon" href="/apple.png">
			<link rel="fluid-icon" href="/fluid.png">
			<link rel="shortcut icon" href=favicon.svg>
		</head><body></body></html>`,
		"https://example.com/posts/hello",
	);
	assert.deepEqual(metadata, {
		title: "大村健心のホームページへようこそ！",
		description: "OG の説明 & あ",
		image: "https://example.com/og.png?a=1&b=2",
		icon: "https://example.com/posts/favicon.svg",
	});
});

test("falls back to <title>, description and /favicon.ico", () => {
	assert.deepEqual(
		parseLinkMetadata(
			`<title>Example &lt;Domain&gt;</title><meta name="Description" content="説明">`,
			"https://example.com/a/b",
		),
		{
			title: "Example <Domain>",
			description: "説明",
			image: undefined,
			icon: "https://example.com/favicon.ico",
		},
	);
	assert.deepEqual(parseLinkMetadata("", "https://example.com/"), {
		title: undefined,
		description: undefined,
		image: undefined,
		icon: "https://example.com/favicon.ico",
	});
});

test("ignores scripts and the body, keeps quoted '>' and follows <base href>", () => {
	assert.deepEqual(
		parseLinkMetadata(
			`<head>
				<script>document.write('<meta property="og:title" content="スクリプトの中">')</script>
				<base href="/assets/">
				<meta property="og:title" content="Revenue > forecast">
				<meta property="og:image" content="og.png">
				<link rel="icon" href="brand.svg">
			</head><body><svg><title>Menu</title></svg>
			<meta name="description" content="本文の中"></body>`,
			"https://example.com/posts/a",
		),
		{
			title: "Revenue > forecast",
			description: undefined,
			image: "https://example.com/assets/og.png",
			icon: "https://example.com/assets/brand.svg",
		},
	);
	// <head> にタイトルが無ければ、本文の SVG の <title> は使わない。favicon.ico はページのオリジンから
	assert.deepEqual(
		parseLinkMetadata(
			`<head><base href="https://cdn.example.net/x/"></head><body><svg><title>Menu</title></svg>`,
			"https://example.com/posts/a",
		),
		{
			title: undefined,
			description: undefined,
			image: undefined,
			icon: "https://example.com/favicon.ico",
		},
	);
});

test("tag-like text inside attribute values is not a boundary; entities decode once", () => {
	assert.deepEqual(
		parseLinkMetadata(
			`<head>
				<!-- </head> -->
				<meta name="description" content="Using the <body> element">
				<meta property="og:image" content="/covers/A&amp;amp;B.png">
				<link rel="icon" href="/i.png?a=1&amp;b=2">
				<title>HTML basics</title>
			</head>`,
			"https://example.com/",
		),
		{
			title: "HTML basics",
			description: "Using the <body> element",
			image: "https://example.com/covers/A&amp;B.png",
			icon: "https://example.com/i.png?a=1&b=2",
		},
	);
});

test("keeps reading past a </head> inside a script that spans chunks", async (t) => {
	const encoder = new TextEncoder();
	let cancelled = false;
	const parts = [
		`<head><script>const marker = "</head>";`,
		// 属性値の途中で切れていても、その中の <body> を本文の始まりと見なさない
		`</script><meta name="description" content="Using the <body>`,
		` element"><title>本当のタイトル</title></head><body>`,
		`<p>読まれない本文</p>`,
	];
	const body = new ReadableStream(
		{
			pull(controller) {
				const part = parts.shift();
				if (part === undefined) controller.close();
				else controller.enqueue(encoder.encode(part));
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	t.mock.method(
		globalThis,
		"fetch",
		async () => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
	);
	const metadata = await getLinkMetadata(
		"https://example.com/chunked",
		new Request("https://site.example/"),
	);
	assert.equal(metadata?.title, "本当のタイトル");
	assert.equal(metadata?.description, "Using the <body> element");
	// </head> まで読んだら、本文は読まずに打ち切る
	assert.equal(cancelled, true);
	assert.equal(parts.length, 1);
});

test("stops at a </head> whose '>' arrives in the next chunk", async (t) => {
	const encoder = new TextEncoder();
	// <body> の開始タグを省略したページ。</head> を見逃すと本文を読み続けてしまう
	const parts = [`<head><title>分割</title></head`, `>`, `<p>読まれない本文</p>`];
	const body = new ReadableStream(
		{
			pull(controller) {
				const part = parts.shift();
				if (part === undefined) controller.close();
				else controller.enqueue(encoder.encode(part));
			},
		},
		{ highWaterMark: 0 },
	);
	t.mock.method(
		globalThis,
		"fetch",
		async () => new Response(body, { headers: { "Content-Type": "text/html" } }),
	);
	const metadata = await getLinkMetadata(
		"https://example.com/split",
		new Request("https://site.example/"),
	);
	assert.equal(metadata?.title, "分割");
	assert.equal(parts.length, 1);
});

test("fetches the head once, decodes the charset, and reuses the cached result", async (t) => {
	const stored = new Map();
	globalThis.caches = {
		open: async () => ({
			match: async (key) => stored.get(key)?.clone(),
			put: async (key, response) => void stored.set(key, response),
		}),
	};
	t.after(() => delete globalThis.caches);

	// "タイトル" を Shift_JIS で
	const sjis = Uint8Array.from([0x83, 0x5e, 0x83, 0x43, 0x83, 0x67, 0x83, 0x8b]);
	const body = new Blob(["<head><meta charset=shift_jis><title>", sjis, "</title></head>"]);
	const fetchMock = t.mock.method(globalThis, "fetch", async (_url, init) => {
		assert.equal(init.headers["User-Agent"], LINK_PREVIEW_USER_AGENT);
		return new Response(body, { headers: { "Content-Type": "text/html" } });
	});

	const request = new Request("https://site.example/posts/a");
	const first = await getLinkMetadata("https://example.com/page", request);
	assert.equal(first?.title, "タイトル");
	const second = await getLinkMetadata("https://example.com/page", request);
	assert.deepEqual(second, { title: "タイトル", icon: "https://example.com/favicon.ico" });
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("returns null without fetching for invalid URLs and for its own requests", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("nope"));
	const request = new Request("https://site.example/");
	assert.equal(await getLinkMetadata("ftp://example.com", request), null);
	const own = new Request("https://site.example/", {
		headers: { "User-Agent": LINK_PREVIEW_USER_AGENT },
	});
	assert.equal(await getLinkMetadata("https://site.example/posts/a", own), null);
	assert.equal(fetchMock.mock.callCount(), 0);

	// HTML でないレスポンスや失敗は null（caches が無い環境でも落ちない）
	assert.equal(await getLinkMetadata("https://example.com/file.pdf", request), null);
	assert.equal(fetchMock.mock.callCount(), 1);

	// HTML でも、タイトル・説明・画像がどれも無ければ null（/favicon.ico だけのカードを出さない）
	fetchMock.mock.mockImplementation(
		async () =>
			new Response("<head><script src=app.js></script></head>", {
				headers: { "Content-Type": "text/html" },
			}),
	);
	assert.equal(await getLinkMetadata("https://example.com/spa", request), null);
});
