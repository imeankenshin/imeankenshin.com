import assert from "node:assert/strict";
import test from "node:test";
import { htmlToMarkdown, prefersMarkdown } from "../src/utils/markdown.ts";

const PAGE = new URL("https://imeankenshin.com/posts/hello");

test("prefersMarkdown picks Markdown only when it is asked for at least as much as HTML", () => {
	assert.equal(prefersMarkdown("text/markdown"), true);
	assert.equal(prefersMarkdown("text/markdown, text/html;q=0.9, */*;q=0.8"), true);
	assert.equal(prefersMarkdown("text/markdown, text/html, */*"), true);
	assert.equal(prefersMarkdown("Text/Markdown ; charset=utf-8"), true);
	assert.equal(prefersMarkdown("text/html, text/markdown;q=0.5"), false);
	assert.equal(prefersMarkdown("text/markdown;q=0"), false);
	assert.equal(prefersMarkdown(null), false);
	assert.equal(prefersMarkdown(""), false);
	assert.equal(prefersMarkdown("*/*"), false);
	assert.equal(prefersMarkdown("text/*"), false);
	assert.equal(prefersMarkdown("text/markdown;q=0.2, text/*"), false);
	assert.equal(prefersMarkdown("text/markdown;q=0.5, */*"), false);
	assert.equal(prefersMarkdown("text/markdown;q=0.2, text/html;q=0, */*"), true);
	// Chrome's navigation Accept.
	assert.equal(
		prefersMarkdown(
			"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
		),
		false,
	);
});

const page = (main, head = "") => `<!doctype html><html><head>
<title>Hello ー imeankenshin.com</title>
<meta name="description" content="A &quot;first&quot; post">
<link rel="canonical" href="/posts/hello">${head}
</head><body>
<header><a href="/">imeankenshin.com</a><nav><a href="/posts">ブログ</a></nav></header>
<main><div class="wrap">${main}</div></main>
<footer>© 2026 <a href="/privacy">プライバシーポリシー</a></footer>
<script>console.log("analytics")</script>
</body></html>`;

test("htmlToMarkdown writes front matter and the content of <main> only", () => {
	const markdown = htmlToMarkdown(
		page(`<article><h1>Hello</h1><p>Body <strong>text</strong>.</p></article>`),
		PAGE,
	);
	assert.equal(
		markdown,
		[
			"---",
			'title: "Hello ー imeankenshin.com"',
			'description: "A \\"first\\" post"',
			'url: "https://imeankenshin.com/posts/hello"',
			"---",
			"",
			"# Hello",
			"",
			"Body **text**.",
			"",
		].join("\n"),
	);
});

test("htmlToMarkdown leaves out navigation, scripts and decorative images", () => {
	const markdown = htmlToMarkdown(
		page(`<h1>Hello</h1>
<nav class="toc" aria-label="目次"><a href="#a">目次の項目</a></nav>
<img class="avatar" src="/avatar.png" alt="">
<p><span class="sr-only">自分：</span><span>こんにちは</span></p>
<a href="https://x.com/someone/status/1"><svg aria-hidden="true"><path d=""/></svg></a>
<button>コピー</button>
<script>alert(1)</script>
<img src="/photo.jpg" alt="写真">`),
		PAGE,
	);
	assert.doesNotMatch(markdown, /目次|avatar|コピー|alert|status\/1/);
	assert.match(markdown, /自分：こんにちは/);
	assert.match(markdown, /!\[写真\]\(https:\/\/imeankenshin\.com\/photo\.jpg\)/);
});

test("htmlToMarkdown makes link URLs absolute and keeps them as written", () => {
	const markdown = htmlToMarkdown(
		page(`<p><a href="/tag/hello">#はじめに</a>
<a href="https://x.com/miyayu_jp">@miyayu_jp</a>
<a href="https://example.com/a_(b)*c">paren</a>
<a href="#section">here</a></p>`),
		PAGE,
	);
	assert.match(markdown, /\[#はじめに\]\(https:\/\/imeankenshin\.com\/tag\/hello\)/);
	assert.match(markdown, /\(https:\/\/x\.com\/miyayu_jp\)/);
	assert.match(markdown, /\(https:\/\/example\.com\/a_%28b%29\*c\)/);
	assert.match(markdown, /\[here\]\(https:\/\/imeankenshin\.com\/posts\/hello#section\)/);
});

test("htmlToMarkdown uses the request URL without a canonical link or description", () => {
	const markdown = htmlToMarkdown(
		"<html><head><title>T</title></head><body><main><p>x</p></main></body></html>",
		new URL("https://imeankenshin.com/posts?page=2"),
	);
	assert.equal(
		markdown,
		'---\ntitle: "T"\nurl: "https://imeankenshin.com/posts?page=2"\n---\n\nx\n',
	);
});
