/*
 * この oracle は、「Xのポスト」ブロックを保存するときに `toXPostSnapshot` が作る本文
 * （`snapshot.text`）の約束を担う。約束とは、FxTwitter の `raw_text` が表示範囲として示す本文を、
 * URL・メンション・ハッシュタグをその場所でリンクにしたうえで、欠けも重複もなく並べること。
 * 担当するコードは `src/plugins/x-post/post.ts#toTextParts` とそこから呼ばれる関数。
 *
 * ```ts
 * toXPostSnapshot(status).text // raw_text.text = "R&amp;D 😀 @Bob https://t.co/x"
 * // → ["R&D 😀 ", {"@Bob" → x.com/Bob}, {"e.com" → https://e.com/}]: 表示範囲の本文を順に、リンクはその場所に
 * // → 位置が 4 通りの数え方のどれで書かれていても同じ
 * toXPostSnapshot(太字や壊れた facet を足した status).text // → 足す前と同じ
 * toXPostSnapshot({ ...status, raw_text: どんな値でも }) // → 例外を投げずに返る
 * toXPostSnapshot({ ...status, raw_text: undefined, text: " hi\n" }).text // → [{ text: "hi" }]
 * ```
 *
 * 戻した本文 "< 🇯🇵😀#tag&xxx" で、位置を UTF-16 で数えると #tag は [8, 12]、本文の終わりは 16。
 * ところが &amp; を戻す前の本文をコードポイントで数えても #tag は [8, 12] になる（🇯🇵😀 で増える
 * 3 単位と &lt; で増える 3 文字が釣り合う）。facet だけでは、どちらの数え方か決まらない。
 * 後者で終わりの 16 を読むと "&" の直後になり、"xxx" が消える。
 *
 * 動く部分は 3 つ。数え方（コードポイントか UTF-16 か、&amp; などを戻す前か後か）、facet（位置と
 * `original`）、表示範囲（`display_text_range`。返信先の @ と末尾の画像リンクを外す）。X はポストごとに
 * 数え方を変えるが、1 つのポストの中では facet も表示範囲も同じ数え方で書く。
 *
 * 本文の再現: 数え方がどれでも、表示範囲の本文を順に並べ、メンションとハッシュタグは書かれた文字列の
 * ままリンクにし、URL は `display`（無ければリンク先）を文字列にして `replacement`（http(s) でなければ
 * `original`）へリンクし、画像の t.co は除き、隣り合うプレーンテキストはつなげ、先頭と末尾の空白だけを
 * 落としたものになる（post.ts の toTextParts の JSDoc と、x-post.test.mjs の「位置はどちらの本文で
 * 数えていても読める」）。X のユーザー名は 15 文字までの英数字と _ なので、16 文字の「メンション」は
 * プレーンテキストのまま残る。誤ると本文の末尾が欠けたり、隠れた画像リンクの頭がはみ出したりする。
 * ハッシュタグとメンションは大文字小文字を区別せずに照合し、文字列は書かれたまま、リンク先は
 * `original` の綴りにする。書式の facet や、位置が壊れた facet、`original` が合わない facet は本文を
 * 変えない。どんな `raw_text` でも例外を投げず、元の本文に無い孤立サロゲートを作らない。
 *
 * 重なった facet: リンクの facet どうしが重なるときは、先に始まる facet を使い、それと重なる facet は
 * 無視する（post.ts の「重なっているものは無視する」）。無視した facet の文字のうち、使った facet の外に
 * あるものはプレーンテキストとして残る。http(s) のリンクが無い URL: `replacement` も `original` も
 * http(s) でない URL の facet は、その位置の文字列をプレーンテキストとして残し、前後とつなげる。
 * `raw_text` が無いとき: `raw_text` が無いか、その `text` が文字列でなければ、status の `text` の前後の
 * 空白を落とした 1 断片にする（空白だけなら何も出さない）。
 *
 * model は history を「書かれた本文」と「リンクになりうる範囲」にし、1 つの規則で期待する断片を作る。
 * 本文を先頭から読み、範囲が始まる位置に来たら、その範囲をリンク 1 つとして出して範囲の終わりまで飛ぶ。
 * 使った範囲と重なる範囲は使わない。範囲の外の文字はプレーンテキストとしてつなげる。種類ごとに違うのは
 * 「範囲が何のリンクになるか」の 1 か所だけ。model は数え方を知らないので、production が数え方を
 * 読み違えると本文の違いとして現れる。history は本文の部品の並び（プレーンテキスト・メンション・
 * ハッシュタグ・URL）と、その上に重ねる URL の facet を持ち、4 通りの数え方のどれかで `raw_text` に
 * 組み立てる。constructed history は 4 通りの数え方、返信先の @、末尾の画像リンク、上の「数え方が
 * 決まらない」形、3 通りの重なり方などを毎回通る。driver は `toXPostSnapshot` を呼び、`text`
 * （null ならそのまま）か投げた例外を記録する。
 *
 * limit: 数え方を決める facet が無く、表示範囲の外に facet の無い文字があるポスト（引用の URL など）は
 * どの数え方かを本文から決められないので、history に含めない。表示範囲の外にあるのは返信先の @ と
 * 画像リンク（どちらも facet が付く）だけ。2 つの facet が同じ位置から始まる重なりは、どちらを使うか
 * 決まっていないので作らない。重ねる facet は URL だけ（`original` はその位置の文字列）。
 * カード・記事・画像の変換は別の約束で、ここでは見ない。
 */
import * as fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import { toXPostSnapshot } from "../src/plugins/x-post/post.ts";

const DECISION =
	"Decision by Kenshin (GitHub imeankenshin), 2026-12-04: 表示範囲の末尾が欠けるのはバグ。" +
	"表示範囲の端（本文の終わりか、表示範囲の外の facet の直前）も数え方の手がかりにし、端が文字の途中に落ちる読み方は選ばない。" +
	"ハッシュタグもメンションと同じく大文字小文字を区別せずに照合する";
const DECISION_OVERLAPS =
	"Decision by Kenshin (GitHub imeankenshin), 2026-12-05: 表示範囲の端で絵文字を割って孤立サロゲートを作るのはバグ。" +
	"重なった facet は先に始まるものを使い、それと重なるものは無視する。" +
	"raw_text が無いときは text の前後の空白を落とした 1 断片にする。" +
	"http(s) のリンクが無い URL の facet は、その位置の文字列をプレーンテキストとして残す";

// ---------------------------------------------------------------------------
// history: 本文の並び

/** 位置の数え方。コードポイントか UTF-16 か × &amp; などを戻した後か前か */
type Convention = "cpText" | "cpRaw" | "u16Text" | "u16Raw";
const CONVENTIONS: readonly Convention[] = ["cpText", "cpRaw", "u16Text", "u16Raw"];

type Segment =
	| { kind: "plain"; tokens: string[] }
	| { kind: "mention"; handle: string; at: "@" | "＠"; lower: boolean }
	| { kind: "hashtag"; tag: string; hash: "#" | "＃"; lower: boolean }
	| { kind: "url"; code: string; target: string; display: string | null };

/**
 * 本文に重ねる URL の facet。位置は本文（表示範囲）のコードポイントで数え、from は本文の長さで割った余り、
 * 終わりは本文の終わりで止める。original はその位置の文字列
 */
interface Overlay {
	from: number;
	length: number;
	target: string;
	display: string | null;
}

interface Post {
	convention: Convention;
	/** 返信先（表示範囲の前に @ユーザー名 として付く） */
	prefix: string[];
	body: Segment[];
	overlays: Overlay[];
	/** 表示範囲の後ろに画像の t.co が付くか */
	media: boolean;
}

// 絵文字（サロゲートペア、国旗は 2 コードポイント）、& < >（X が &amp; などにする）、日本語、改行、
// facet の無い t.co（記事だけのポストの本文と同じ形）
const PLAIN_TOKENS = [
	"hi",
	"x",
	"日本語",
	"。",
	"é",
	"😀",
	"🇯🇵",
	"&",
	"<",
	">",
	"R&D",
	" ",
	"  ",
	"\n",
	"https://t.co/zz",
	// UTF-16 で 1 単位の最後の文字（サロゲートペアになる手前）
	"\uFFFF",
] as const;
const HANDLES = ["alice", "Bob_1", "NHK", "abcdefghijklmnop"] as const;
const URL_TARGETS = [
	"https://example.com/a",
	"https://example.com/b?q=1",
	"javascript:alert(1)",
] as const;

const segmentArbitrary = (hashtagCase: boolean): fc.Arbitrary<Segment> =>
	fc.oneof(
		{
			weight: 4,
			arbitrary: fc.record({
				kind: fc.constant("plain" as const),
				tokens: fc.array(fc.constantFrom(...PLAIN_TOKENS), { minLength: 1, maxLength: 4 }),
			}),
		},
		fc.record({
			kind: fc.constant("mention" as const),
			handle: fc.constantFrom(...HANDLES),
			at: fc.constantFrom("@" as const, "＠" as const),
			lower: fc.boolean(),
		}),
		fc.record({
			kind: fc.constant("hashtag" as const),
			tag: fc.constantFrom("tag", "Tag", "OSS", "日本", "a_1"),
			hash: fc.constantFrom("#" as const, "＃" as const),
			lower: hashtagCase ? fc.boolean() : fc.constant(false),
		}),
		fc.record({
			kind: fc.constant("url" as const),
			code: fc.constantFrom("abc", "XyZ"),
			target: fc.constantFrom(...URL_TARGETS),
			display: fc.constantFrom("example.com/a", "example.com/…", null),
		}),
	);

const overlayArbitrary = (targets: readonly string[]): fc.Arbitrary<Overlay> =>
	fc.record({
		from: fc.nat(30),
		length: fc.integer({ min: 1, max: 8 }),
		target: fc.constantFrom(...targets),
		display: fc.constantFrom("example.com/c", null),
	});

const postArbitrary = (
	hashtagCase: boolean,
	// 重ねる facet が無い形は、空の配列だけを作る（fc.constant は配列を取り戻せない）
	overlays: fc.Arbitrary<Overlay[]> = fc.array(overlayArbitrary(URL_TARGETS), { maxLength: 0 }),
): fc.Arbitrary<Post> =>
	fc.record({
		convention: fc.constantFrom(...CONVENTIONS),
		prefix: fc.array(fc.constantFrom("alice", "Bob_1"), { maxLength: 2 }),
		body: fc.array(segmentArbitrary(hashtagCase), { maxLength: 7 }),
		overlays,
		media: fc.boolean(),
	});

// ---------------------------------------------------------------------------
// history から FxTwitter の raw_text を組み立てる（入力を作るだけで、期待する答えは作らない）

const escapeHtml = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const codePoints = (text: string) => [...text].length;
const COUNT: Record<Convention, (text: string) => number> = {
	cpText: codePoints,
	cpRaw: (text) => codePoints(escapeHtml(text)),
	u16Text: (text) => text.length,
	u16Raw: (text) => escapeHtml(text).length,
};

const written = (segment: Segment): string => {
	switch (segment.kind) {
		case "plain":
			return segment.tokens.join("");
		case "mention":
			return segment.at + (segment.lower ? segment.handle.toLowerCase() : segment.handle);
		case "hashtag":
			return segment.hash + (segment.lower ? segment.tag.toLowerCase() : segment.tag);
		case "url":
			return `https://t.co/${segment.code}`;
	}
};

/** リンクになりうるもの。facet の type と original（と URL の replacement・display）にあたる */
type Link =
	| { kind: "mention"; handle: string }
	| { kind: "hashtag"; tag: string }
	| { kind: "url"; original: string; target: string; display: string | null };

/** リンクになりうる範囲。位置は本文（表示範囲）のコードポイントで数える */
interface LinkRange {
	from: number;
	to: number;
	link: Link;
}

/** history の本文と、リンクになりうる範囲（facet の並びの順） */
function layout(post: Post): { chars: string[]; ranges: LinkRange[] } {
	const chars: string[] = [];
	const ranges: LinkRange[] = [];
	for (const segment of post.body) {
		const slice = written(segment);
		const from = chars.length;
		chars.push(...slice);
		const to = chars.length;
		switch (segment.kind) {
			case "mention":
				ranges.push({ from, to, link: { kind: "mention", handle: segment.handle } });
				break;
			case "hashtag":
				ranges.push({ from, to, link: { kind: "hashtag", tag: segment.tag } });
				break;
			case "url":
				ranges.push({
					from,
					to,
					link: { kind: "url", original: slice, target: segment.target, display: segment.display },
				});
		}
	}
	for (const overlay of post.overlays) {
		if (chars.length === 0) break;
		const from = overlay.from % chars.length;
		const to = Math.min(chars.length, from + overlay.length);
		const original = chars.slice(from, to).join("");
		// 空白だけの original は facet にならない。同じ位置から始まる重なりは limit
		if (!original.trim() || ranges.some((range) => range.from === from)) continue;
		ranges.push({
			from,
			to,
			link: { kind: "url", original, target: overlay.target, display: overlay.display },
		});
	}
	return { chars, ranges };
}

type Facet = Record<string, unknown>;
interface RawText {
	text: string;
	display_text_range: [number, number];
	facets: Facet[];
}

const facetOf = (link: Link): Facet => {
	switch (link.kind) {
		case "mention":
			return { type: "mention", original: link.handle };
		case "hashtag":
			return { type: "hashtag", original: link.tag };
		case "url":
			return {
				type: "url",
				original: link.original,
				replacement: link.target,
				...(link.display !== null && { display: link.display }),
			};
	}
};

function encode(post: Post): RawText {
	const count = COUNT[post.convention];
	let text = "";
	const facets: Facet[] = [];
	for (const handle of post.prefix) {
		facets.push({
			type: "mention",
			original: handle,
			indices: [count(text), count(`${text}@${handle}`)],
		});
		text += `@${handle} `;
	}
	const head = text;
	const { chars, ranges } = layout(post);
	const at = (index: number) => count(head + chars.slice(0, index).join(""));
	for (const { from, to, link } of ranges)
		facets.push({ ...facetOf(link), indices: [at(from), at(to)] });
	text += chars.join("");
	const range: [number, number] = [count(head), count(text)];
	if (post.media) {
		text += " ";
		const from = count(text);
		text += "https://t.co/pic";
		facets.push({
			type: "media",
			original: "https://t.co/pic",
			id: "m1",
			indices: [from, count(text)],
		});
	}
	return { text: escapeHtml(text), display_text_range: range, facets };
}

const FETCHED_AT = new Date("2026-12-04T00:00:00Z");
/** raw_text と text だけを変えた status。text は undefined でもそのまま入れる */
const statusWith = (rawText: unknown, text: unknown) => ({
	id: "1",
	author: { screen_name: "me", name: "Me" },
	created_timestamp: 1_796_346_123,
	raw_text: rawText,
	text,
});

// ---------------------------------------------------------------------------
// model: 並びを順に読む。数え方も facet も見ない

interface Part {
	text: string;
	href?: string;
}

/** http(s) の URL（WHATWG URL として読めて、scheme が http か https）なら、その URL */
function httpUrl(value: string): string | undefined {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** 範囲が何のリンクになるか。リンクにならなければ undefined（その位置の文字列はプレーンテキスト） */
function linkPart(link: Link, text: string): Part | undefined {
	switch (link.kind) {
		case "mention":
			// X のユーザー名は 15 文字までの英数字と _。それより長いものはリンクにならない
			return /^\w{1,15}$/.test(link.handle)
				? { text, href: `https://x.com/${link.handle}` }
				: undefined;
		case "hashtag":
			return { text, href: `https://x.com/hashtag/${encodeURIComponent(link.tag)}` };
		case "url": {
			const href = httpUrl(link.target) ?? httpUrl(link.original);
			return href === undefined ? undefined : { text: link.display ?? href, href };
		}
	}
}

/** 範囲を先頭から読み、使う範囲と、使った範囲と重なるので使わない範囲に分ける */
function chooseRanges(ranges: LinkRange[]): { used: LinkRange[]; skipped: LinkRange[] } {
	const used: LinkRange[] = [];
	const skipped: LinkRange[] = [];
	for (const range of ranges.toSorted((a, b) => a.from - b.from)) {
		const last = used.at(-1);
		if (last && range.from < last.to) skipped.push(range);
		else used.push(range);
	}
	return { used, skipped };
}

/** model の規則そのもの: 本文を先頭から読み、使う範囲はリンクに、範囲の外はプレーンテキストに */
function expectedParts(post: Post): Part[] {
	const { chars, ranges } = layout(post);
	const slice = (from: number, to?: number) => chars.slice(from, to).join("");
	const parts: Part[] = [];
	const pushText = (text: string) => {
		const last = parts.at(-1);
		if (last && last.href === undefined) last.text += text;
		else if (text !== "") parts.push({ text });
	};
	let at = 0;
	for (const range of chooseRanges(ranges).used) {
		pushText(slice(at, range.from));
		const text = slice(range.from, range.to);
		const part = linkPart(range.link, text);
		if (part) parts.push(part);
		else pushText(text);
		at = range.to;
	}
	pushText(slice(at));
	const first = parts[0];
	if (first && first.href === undefined) first.text = first.text.trimStart();
	const last = parts.at(-1);
	if (last && last.href === undefined) last.text = last.text.trimEnd();
	return parts.filter((part) => part.text !== "");
}

// ---------------------------------------------------------------------------
// driver と check の共通部分

function observeSnapshot(
	rawText: unknown,
	observe: (checkpoint: string, value: unknown) => void,
	checkpoint = "text",
	status: unknown = statusWith(rawText, "fallback"),
) {
	try {
		const snapshot = toXPostSnapshot(status, FETCHED_AT);
		observe(checkpoint, snapshot === null ? null : snapshot.text.map((part) => ({ ...part })));
	} catch (error) {
		observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
	}
}

const valueAt = (observations: ReadonlyArray<Observation>, checkpoint: string) =>
	observations.find((observation) => observation.checkpoint === checkpoint)?.value;

function thrown(observations: ReadonlyArray<Observation>, law: string): Verdict | undefined {
	const error = valueAt(observations, "error");
	return error === undefined
		? undefined
		: violation("error", `toXPostSnapshot threw ${String(error)}`, law);
}

/** 別の数え方でも facet の位置がすべて同じで、表示範囲の終わりだけが違う（facet では数え方が決まらない） */
function readingsTie(post: Post): boolean {
	const own = encode(post);
	return CONVENTIONS.some((convention) => {
		if (convention === post.convention) return false;
		const other = encode({ ...post, convention });
		return (
			JSON.stringify(other.facets) === JSON.stringify(own.facets) &&
			other.display_text_range[1] !== own.display_text_range[1]
		);
	});
}

const plain = (...tokens: (typeof PLAIN_TOKENS)[number][]): Segment => ({ kind: "plain", tokens });

/** "< 🇯🇵😀#tag&xxx": UTF-16 で数えた位置が、戻す前の本文のコードポイントの位置と偶然そろう */
const TIED_POST: Post = {
	convention: "u16Text",
	prefix: [],
	body: [
		plain("<", " ", "🇯🇵", "😀"),
		{ kind: "hashtag", tag: "tag", hash: "#", lower: false },
		plain("&", "x", "x", "x"),
	],
	overlays: [],
	media: false,
};

/** 同じ数え方の取り違えを縮めた形 "<🇯🇵😀#tag&hi"（直す前は "&hi" が消えた） */
const TIE_COUNTEREXAMPLE: Post = {
	...TIED_POST,
	body: [
		plain("<", "🇯🇵", "😀"),
		{ kind: "hashtag", tag: "tag", hash: "#", lower: false },
		plain("&", "hi"),
	],
};

/** UTF-16 で 1 単位の最後の文字 U+FFFF の後ろのハッシュタグ */
const LAST_BMP_POST: Post = {
	convention: "cpText",
	prefix: [],
	body: [
		plain("\uFFFF", " "),
		{ kind: "hashtag", tag: "tag", hash: "#", lower: false },
		plain(" ", "x"),
	],
	overlays: [],
	media: false,
};

/** 返信先・絵文字・&・メンション・URL・画像リンクがそろったポスト。calibration の土台 */
const ORDINARY_POST: Post = {
	convention: "u16Raw",
	prefix: ["alice"],
	body: [
		plain("hi", " ", "😀", " "),
		{ kind: "mention", handle: "Bob_1", at: "@", lower: true },
		plain(" ", "R&D", " "),
		{ kind: "url", code: "abc", target: "https://example.com/a", display: "example.com/a" },
		plain(" ", "日本語"),
		{ kind: "hashtag", tag: "tag", hash: "#", lower: false },
	],
	overlays: [],
	media: true,
};

const conventionState = (convention: Convention) => `counted as ${convention}`;

// ---------------------------------------------------------------------------
// law 1: 本文の再現

const SHOWN_TEXT = "shown text";

oracleProperty({
	id: "x-post-text/shown-text",
	law: {
		statement:
			"For every post built from plain text, mentions, hashtags, and URLs whose facets do not overlap, with optional reply mentions before the display range and an optional media link after it, whose facets and display range use any one of the four counting conventions, toXPostSnapshot(status).text is the display range's text in order: mentions and hashtags linked as written, URLs shown as display (or the link) linking to replacement (or original when replacement is not http(s)), media links removed, adjacent plain text joined, and only the leading and trailing whitespace dropped.",
		authority: `src/plugins/x-post/post.ts toTextParts JSDoc (位置の数え方はポストによって違う…各 facet について…合う数え方を探して使う…表示範囲は…数え方で読む); scripts/x-post.test.mjs "formatting facets do not hide links, and HTML entities are decoded" (位置はどちらの本文で数えていても読める); ${DECISION}`,
		limits:
			"Posts where no facet decides the counting convention and text without a facet lies outside the display range are not generated: nothing in the post decides how to read the range. Hashtags are written in their original case here (the case law covers the rest). Cards, articles, and media conversion are not observed.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: postArbitrary(false),
		runs: 300,
		fixedSeeds: [20261204],
		states: [...CONVENTIONS.map(conventionState), "readings tie", "reply prefix", "media tail"],
		constructed: [
			...CONVENTIONS.map((convention) => ({
				name: `counted as ${convention}`,
				enters: [conventionState(convention)],
				build: (post: Post): Post => ({ ...post, convention }),
			})),
			{ name: "readings tie", enters: ["readings tie"], build: (): Post => TIED_POST },
			{
				name: "reply prefix",
				enters: ["reply prefix"],
				build: (post: Post): Post => ({ ...post, prefix: ["alice", "Bob_1"] }),
			},
			{
				name: "media tail",
				enters: ["media tail"],
				build: (post: Post): Post => ({ ...post, media: true }),
			},
		],
		fixed: [
			{ name: "ordinary post", history: ORDINARY_POST },
			{ name: "tie counterexample", history: TIE_COUNTEREXAMPLE },
			{ name: "U+FFFF before a hashtag", history: LAST_BMP_POST },
		],
	},
	work: { ratio: 1 },
	model: (post) => expectedParts(post),
	reached: (post) => [
		conventionState(post.convention),
		...(readingsTie(post) ? ["readings tie"] : []),
		...(post.prefix.length > 0 ? ["reply prefix"] : []),
		...(post.media ? ["media tail"] : []),
	],
	driver: (post, observe) => observeSnapshot(encode(post), observe),
	check: (_post, observations, expected) =>
		thrown(observations, SHOWN_TEXT) ??
		differs("text", SHOWN_TEXT, valueAt(observations, "text"), expected) ??
		pass,
	calibrations: [
		{
			name: "the last character is cut off",
			law: SHOWN_TEXT,
			history: { fixed: "ordinary post" },
			corrupt: (trace) =>
				trace.map((observation) => {
					if (observation.checkpoint !== "text" || !Array.isArray(observation.value))
						return observation;
					const parts = observation.value as Part[];
					const last = parts.at(-1)!;
					return {
						...observation,
						value: [...parts.slice(0, -1), { ...last, text: last.text.slice(0, -1) }],
					};
				}),
		},
		{
			name: "a hidden media link leaks into the text",
			law: SHOWN_TEXT,
			history: { fixed: "ordinary post" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text" && Array.isArray(observation.value)
						? { ...observation, value: [...(observation.value as Part[]), { text: " h" }] }
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 2: ハッシュタグは大文字小文字を区別しない

const HASHTAG_CASE = "hashtag case";
const links = (parts: unknown) =>
	Array.isArray(parts) ? (parts as Part[]).filter((part) => part.href !== undefined) : parts;

oracleProperty({
	id: "x-post-text/hashtag-case",
	law: {
		statement:
			"For every hashtag facet whose original differs from the written tag only in letter case, the tag becomes a link whose text is the tag as written and whose target is the hashtag page of original, in the same place among the post's links.",
		authority: DECISION,
		limits:
			"Compares only the links (text and target, in order); the plain text around them belongs to the shown-text law. Case folding is checked for ASCII letters.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: postArbitrary(true),
		runs: 200,
		fixedSeeds: [20261204],
		states: ["hashtag in another case"],
		constructed: [
			{
				name: "hashtag in another case",
				enters: ["hashtag in another case"],
				build: (post: Post): Post => ({
					...post,
					body: [...post.body.slice(0, 6), { kind: "hashtag", tag: "Tag", hash: "#", lower: true }],
				}),
			},
		],
		fixed: [{ name: "ordinary post", history: ORDINARY_POST }],
	},
	model: (post) => links(expectedParts(post)),
	reached: (post) =>
		post.body.some(
			(segment) =>
				segment.kind === "hashtag" && segment.lower && segment.tag !== segment.tag.toLowerCase(),
		)
			? ["hashtag in another case"]
			: [],
	driver: (post, observe) => observeSnapshot(encode(post), observe),
	check: (_post, observations, expected) =>
		thrown(observations, HASHTAG_CASE) ??
		differs("text", HASHTAG_CASE, links(valueAt(observations, "text")), expected) ??
		pass,
	calibrations: [
		{
			name: "a hashtag loses its link",
			law: HASHTAG_CASE,
			history: { fixed: "ordinary post" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text" && Array.isArray(observation.value)
						? {
								...observation,
								value: (observation.value as Part[]).map((part) =>
									part.text.startsWith("#") ? { text: part.text } : part,
								),
							}
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 3: 関係のない facet は本文を変えない（同じポストを facet を足して読み直し、結果を比べる）

type Noise =
	| { kind: "format"; type: "bold" | "italic" | "inline_media"; from: number; to: number }
	| {
			kind: "broken";
			type: "mention" | "hashtag" | "url" | "media";
			shape: "reversed" | "negative" | "past end" | "fractional" | "not a pair" | "missing";
	  }
	| {
			kind: "mismatch";
			type: "mention" | "hashtag" | "url" | "media";
			from: number;
			length: number;
	  };

interface NoisyPost {
	post: Post;
	noise: Noise[];
	/** 足す facet を元の facet の前に入れるか後ろに入れるか */
	first: boolean;
}

const LINKED_TYPES = ["mention", "hashtag", "url", "media"] as const;
const noiseArbitrary: fc.Arbitrary<Noise> = fc.oneof(
	fc.record({
		kind: fc.constant("format" as const),
		type: fc.constantFrom("bold" as const, "italic" as const, "inline_media" as const),
		from: fc.nat(40),
		to: fc.nat(40),
	}),
	fc.record({
		kind: fc.constant("broken" as const),
		type: fc.constantFrom(...LINKED_TYPES),
		shape: fc.constantFrom(
			"reversed" as const,
			"negative" as const,
			"past end" as const,
			"fractional" as const,
			"not a pair" as const,
			"missing" as const,
		),
	}),
	fc.record({
		kind: fc.constant("mismatch" as const),
		type: fc.constantFrom(...LINKED_TYPES),
		from: fc.nat(40),
		length: fc.integer({ min: 1, max: 8 }),
	}),
);

/** 本文に無い "zzzz" を original にするので、どの数え方でも合わない */
function noiseFacet(noise: Noise, rawLength: number): Facet {
	switch (noise.kind) {
		case "format":
			return { type: noise.type, indices: [noise.from, noise.to] };
		case "mismatch":
			return {
				type: noise.type,
				indices: [noise.from, noise.from + noise.length],
				original: "zzzz",
			};
		case "broken": {
			const indices = {
				reversed: [3, 1],
				negative: [-2, 2],
				"past end": [rawLength + 5, rawLength + 9],
				fractional: [0.5, 2.5],
				"not a pair": "0,2",
				missing: undefined,
			}[noise.shape];
			return {
				type: noise.type,
				indices,
				original: noise.type === "url" ? "https://t.co/abc" : "tag",
			};
		}
	}
}

const UNRELATED = "unrelated facets";

oracleProperty({
	id: "x-post-text/unrelated-facets",
	law: {
		statement:
			"For every post in the shown-text law's domain, adding formatting facets (bold, italic, inline_media), facets with malformed indices (reversed, negative, past the end, fractional, not a pair, missing), or linking facets whose original matches no text, anywhere in the facet list, leaves toXPostSnapshot(status).text unchanged.",
		authority:
			'src/plugins/x-post/post.ts toTextParts (太字などの書式や画像の位置（inline_media）は扱わない; どれでも合わない facet…は使わない); scripts/x-post.test.mjs "formatting facets do not hide links, and HTML entities are decoded"',
		limits:
			"A relation between two readings of the same post: it does not judge whether either reading is right (the shown-text law does). Added facets never match the text, so overlapping linked facets are not covered.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: fc.record({
			post: postArbitrary(true),
			noise: fc.array(noiseArbitrary, { minLength: 1, maxLength: 4 }),
			first: fc.boolean(),
		}) satisfies fc.Arbitrary<NoisyPost>,
		runs: 200,
		fixedSeeds: [20261204],
		fixed: [
			{
				name: "ordinary post with bold",
				history: {
					post: ORDINARY_POST,
					noise: [{ kind: "format", type: "bold", from: 0, to: 40 }],
					first: true,
				},
			},
		],
	},
	model: () => null,
	driver: ({ post, noise, first }, observe) => {
		const raw = encode(post);
		const added = noise.map((item) => noiseFacet(item, raw.text.length));
		observeSnapshot(raw, observe, "text");
		observeSnapshot(
			{ ...raw, facets: first ? [...added, ...raw.facets] : [...raw.facets, ...added] },
			observe,
			"text with unrelated facets",
		);
	},
	check: (_history, observations) =>
		thrown(observations, UNRELATED) ??
		differs(
			"text with unrelated facets",
			UNRELATED,
			valueAt(observations, "text with unrelated facets"),
			valueAt(observations, "text"),
		) ??
		pass,
	calibrations: [
		{
			name: "a bold facet drops the text it covers",
			law: UNRELATED,
			history: { fixed: "ordinary post with bold" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text with unrelated facets"
						? { ...observation, value: [] }
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 6: 重なった facet は、先に始まるものを使う

const OVERLAPS = "overlapping facets";
const INSIDE = "a facet inside the used one";
const CROSSING = "a facet running past the used one";
const AFTER_SKIPPED = "a facet starting inside an ignored one";

const within = (outer: LinkRange, offset: number) => outer.from <= offset && offset < outer.to;

function overlapStates(post: Post): string[] {
	const { used, skipped } = chooseRanges(layout(post).ranges);
	return [
		...(skipped.some((s) => used.some((u) => within(u, s.from) && s.to <= u.to)) ? [INSIDE] : []),
		...(skipped.some((s) => used.some((u) => within(u, s.from) && u.to < s.to)) ? [CROSSING] : []),
		...(used.some((u) => skipped.some((s) => within(s, u.from))) ? [AFTER_SKIPPED] : []),
	];
}

/**
 * "hi @alice x" に URL の facet を 2 つ重ねる。"i @a" は @alice より先に始まるので使い、@alice は無視して
 * 外にある "lice" を残す。"ce " は無視した @alice の中から始まるが、使った "i @a" とは重ならないので使う
 */
const OVERLAP_POST: Post = {
	convention: "u16Raw",
	prefix: [],
	body: [
		plain("hi", " "),
		{ kind: "mention", handle: "alice", at: "@", lower: false },
		plain(" ", "x"),
	],
	overlays: [
		{ from: 1, length: 4, target: "https://example.com/b?q=1", display: null },
		{ from: 7, length: 3, target: "https://example.com/a", display: "example.com/c" },
	],
	media: false,
};

/** "hi https://t.co/abc" の URL の中に URL の facet "ttps" を重ねる */
const NESTED_POST: Post = {
	convention: "cpText",
	prefix: [],
	body: [
		plain("hi", " "),
		{ kind: "url", code: "abc", target: "https://example.com/a", display: "example.com/a" },
	],
	overlays: [{ from: 4, length: 4, target: "https://example.com/b?q=1", display: null }],
	media: false,
};

oracleProperty({
	id: "x-post-text/overlapping-facets",
	law: {
		statement:
			"For every post in the shown-text law's domain with URL facets laid over it, so that linking facets overlap (but no two start at the same place), toXPostSnapshot(status).text reads the text from the start, uses the facet that starts first, ignores every facet that overlaps a used one, and keeps the characters of an ignored facet outside the used one as plain text.",
		authority: `src/plugins/x-post/post.ts toTextParts (重なっているものは無視する); ${DECISION_OVERLAPS}`,
		limits:
			"Two facets that start at the same place are not generated: which one wins is not decided. Only URL facets are laid over the text (their original is the text they cover).",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: postArbitrary(
			true,
			fc.array(overlayArbitrary(URL_TARGETS), { minLength: 1, maxLength: 3 }),
		),
		runs: 300,
		fixedSeeds: [20261204],
		states: [INSIDE, CROSSING, AFTER_SKIPPED],
		constructed: [
			{
				name: "nested facet",
				enters: [INSIDE],
				build: (post: Post): Post => ({ ...NESTED_POST, convention: post.convention }),
			},
			{
				name: "crossing and chained facets",
				enters: [CROSSING, AFTER_SKIPPED],
				build: (post: Post): Post => ({ ...OVERLAP_POST, convention: post.convention }),
			},
		],
		fixed: [{ name: "crossing and chained facets", history: OVERLAP_POST }],
	},
	model: (post) => expectedParts(post),
	reached: overlapStates,
	driver: (post, observe) => observeSnapshot(encode(post), observe),
	check: (_post, observations, expected) =>
		thrown(observations, OVERLAPS) ??
		differs("text", OVERLAPS, valueAt(observations, "text"), expected) ??
		pass,
	calibrations: [
		{
			name: "the later facet wins",
			law: OVERLAPS,
			history: { fixed: "crossing and chained facets" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text"
						? {
								...observation,
								value: [
									{ text: "hi" },
									{ text: "@alice", href: "https://x.com/alice" },
									{ text: " x" },
								],
							}
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 8: http(s) のリンクが無い URL はプレーンテキストに残る

const NO_HTTP = "url without an http link";
const NO_HTTP_STATE = "URL facet with no http(s) link";

/** "hi x" の "i " に、replacement も original も http(s) でない URL の facet を重ねる */
const NO_HTTP_POST: Post = {
	convention: "cpRaw",
	prefix: [],
	body: [plain("hi", " ", "x")],
	overlays: [{ from: 1, length: 2, target: "javascript:alert(1)", display: "example.com/c" }],
	media: false,
};

oracleProperty({
	id: "x-post-text/url-without-http-link",
	law: {
		statement:
			"For every post in the overlapping-facets law's domain, a used URL facet whose replacement and original are both not http(s) URLs leaves the text it covers as plain text, joined with the plain text before and after it.",
		authority: `src/plugins/x-post/post.ts toHttpUrl (http(s) の URL だけを通す（javascript: などを弾く）); ${DECISION_OVERLAPS}`,
		limits:
			"Real X URL facets have a t.co original, which is http(s); here the original is the covered text. An http(s) URL is what the WHATWG URL parser reads with an http or https scheme.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: postArbitrary(
			true,
			fc.array(overlayArbitrary(["javascript:alert(1)", "mailto:a@example.com"]), {
				minLength: 1,
				maxLength: 3,
			}),
		),
		runs: 200,
		fixedSeeds: [20261204],
		states: [NO_HTTP_STATE],
		constructed: [
			{
				name: "url without an http link",
				enters: [NO_HTTP_STATE],
				build: (post: Post): Post => ({ ...NO_HTTP_POST, convention: post.convention }),
			},
		],
		fixed: [{ name: "url without an http link", history: NO_HTTP_POST }],
	},
	model: (post) => expectedParts(post),
	reached: (post) =>
		chooseRanges(layout(post).ranges).used.some(
			(range) => range.link.kind === "url" && linkPart(range.link, "") === undefined,
		)
			? [NO_HTTP_STATE]
			: [],
	driver: (post, observe) => observeSnapshot(encode(post), observe),
	check: (_post, observations, expected) =>
		thrown(observations, NO_HTTP) ??
		differs("text", NO_HTTP, valueAt(observations, "text"), expected) ??
		pass,
	calibrations: [
		{
			name: "the URL keeps a javascript: link",
			law: NO_HTTP,
			history: { fixed: "url without an http link" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text"
						? {
								...observation,
								value: [
									{ text: "h" },
									{ text: "example.com/c", href: "javascript:alert(1)" },
									{ text: "x" },
								],
							}
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 4 と 5: どんな raw_text でも投げず、文字を割らない

/** 本文を作る部品（&amp; などは戻す前の形）。絵文字とリンクになりうる文字列を多めに入れる */
const RAW_TOKENS = [
	"😀",
	"🇯🇵",
	"&amp;",
	"&lt;",
	"&gt;",
	"a",
	" ",
	"日",
	"#t",
	"@ab",
	"https://t.co/u",
];

interface AnyRawText {
	rawText: unknown;
	text: unknown;
}

const facetLikeArbitrary = fc.record(
	{
		type: fc.oneof(fc.constantFrom("mention", "hashtag", "url", "media", "bold"), fc.anything()),
		indices: fc.oneof(
			fc.tuple(fc.integer({ min: -3, max: 60 }), fc.integer({ min: -3, max: 60 })),
			fc.tuple(fc.double(), fc.double()),
			fc.anything(),
		),
		original: fc.oneof(fc.constantFrom("t", "ab", "AB", "https://t.co/u"), fc.anything()),
		replacement: fc.oneof(fc.constantFrom("https://e.com/", "javascript:x"), fc.anything()),
		display: fc.anything(),
	},
	{ requiredKeys: [] },
);

const rawTextStringArbitrary = fc
	.array(fc.oneof(fc.constantFrom(...RAW_TOKENS), fc.string({ unit: "binary", maxLength: 3 })), {
		maxLength: 12,
	})
	.map(
		(tokens) => tokens.join(""),
		(value) => {
			if (typeof value !== "string") throw new Error("not a string");
			return [...value];
		},
	);

const anyRawTextArbitrary: fc.Arbitrary<AnyRawText> = fc.record({
	rawText: fc.oneof(
		{
			weight: 3,
			arbitrary: fc.record(
				{
					text: fc.oneof({ weight: 4, arbitrary: rawTextStringArbitrary }, fc.anything()),
					display_text_range: fc.oneof(
						fc.tuple(fc.integer({ min: -3, max: 60 }), fc.integer({ min: -3, max: 60 })),
						fc.tuple(fc.nat(), fc.constantFrom(Number.MAX_SAFE_INTEGER, 1e300, Number.NaN)),
						fc.anything(),
					),
					facets: fc.oneof(
						{ weight: 4, arbitrary: fc.array(facetLikeArbitrary, { maxLength: 6 }) },
						fc.anything(),
					),
				},
				{ requiredKeys: [] },
			),
		},
		fc.anything(),
	),
	text: fc.oneof(rawTextStringArbitrary, fc.anything()),
});

const NO_THROW = "no throw";

oracleProperty({
	id: "x-post-text/no-throw",
	law: {
		statement:
			"For every raw_text value and fallback text value (any JSON-like shape, malformed facets and ranges included), toXPostSnapshot returns a snapshot or null instead of throwing.",
		authority:
			"src/plugins/x-post/post.ts toXPostSnapshot JSDoc (FxTwitter の API（v2）の status をスナップショットにする。形が合わなければ null)",
		limits:
			"Varies only raw_text and text; the other status fields are a fixed valid post. Values are fast-check's anything(): no getters that throw, no proxies.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: anyRawTextArbitrary,
		runs: 300,
		fixedSeeds: [20261204],
		fixed: [
			{
				name: "malformed facets",
				history: {
					rawText: {
						text: "#t",
						facets: [{ type: "hashtag", indices: [0, 2] }],
						display_text_range: [0, 1e300],
					},
					text: null,
				},
			},
		],
	},
	work: { ratio: 1 },
	model: () => "returned",
	driver: ({ rawText, text }, observe) => {
		let threw = false;
		observeSnapshot(
			rawText,
			(checkpoint, value) => {
				if (checkpoint === "error") threw = true;
				observe(checkpoint, value);
			},
			"text",
			statusWith(rawText, text),
		);
		observe("outcome", threw ? "threw" : "returned");
	},
	check: (_history, observations, expected) =>
		thrown(observations, NO_THROW) ??
		differs("outcome", NO_THROW, valueAt(observations, "outcome"), expected) ??
		pass,
	calibrations: [
		{
			name: "the call throws",
			law: NO_THROW,
			history: { fixed: "malformed facets" },
			corrupt: (trace) => [
				...trace.filter((observation) => observation.checkpoint !== "outcome"),
				{ checkpoint: "outcome", value: "threw" },
			],
		},
	],
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const WHOLE_CHARACTERS = "whole characters";

oracleProperty({
	id: "x-post-text/whole-characters",
	law: {
		statement:
			"For every raw_text whose text has no lone surrogate, whatever its facets and display range, no part of toXPostSnapshot(status).text contains a lone surrogate.",
		authority: `${DECISION}; ${DECISION_OVERLAPS}`,
		limits:
			"Checks only that characters are whole, not which text is shown (the shown-text law does, on well-formed posts). A raw text that already holds a lone surrogate is not generated.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: fc.record({
			rawText: fc.record({
				text: rawTextStringArbitrary,
				display_text_range: fc.tuple(fc.nat(40), fc.nat(40)),
				facets: fc.array(
					fc.record({
						type: fc.constantFrom("mention", "hashtag", "url", "media"),
						indices: fc.tuple(fc.nat(40), fc.nat(40)),
						original: fc.constantFrom("t", "ab", "https://t.co/u"),
					}),
					{ maxLength: 5 },
				),
			}),
			text: fc.constant(null),
		}),
		runs: 300,
		fixedSeeds: [20261204],
		fixed: [
			{
				name: "emoji at both ends",
				history: {
					rawText: {
						text: "😀#t😀",
						display_text_range: [1, 4],
						facets: [{ type: "hashtag", indices: [2, 4], original: "t" }],
					},
					text: null,
				},
			},
		],
	},
	work: { ratio: 1 },
	model: () => [] as string[],
	driver: ({ rawText }, observe) => observeSnapshot(rawText, observe),
	check: (_history, observations, expected) => {
		const parts = valueAt(observations, "text");
		const split = Array.isArray(parts)
			? (parts as Part[]).map((part) => part.text).filter((text) => LONE_SURROGATE.test(text))
			: [];
		return (
			thrown(observations, WHOLE_CHARACTERS) ??
			differs("text", WHOLE_CHARACTERS, split, expected) ??
			pass
		);
	},
	calibrations: [
		{
			name: "an emoji is cut in half",
			law: WHOLE_CHARACTERS,
			history: { fixed: "emoji at both ends" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text"
						? { ...observation, value: [{ text: "\uD83D" }] }
						: observation,
				),
		},
	],
});

// ---------------------------------------------------------------------------
// law 7: raw_text が無いときは text を使う

const FALLBACK = "fallback text";
const PADDED = "text with surrounding whitespace";
const BLANK = "blank text";
const NOT_STRING = "text that is not a string";
const RAW_WITHOUT_TEXT = "raw_text without string text";

const fallbackTextArbitrary = fc
	.array(
		fc.oneof(
			fc.constantFrom(" ", "\n", "\t", "\u3000", "hi", "日本語", "😀", "&amp;", "R&D"),
			fc.string({ maxLength: 2 }),
		),
		{ maxLength: 10 },
	)
	.map(
		(tokens) => tokens.join(""),
		(value) => {
			if (typeof value !== "string") throw new Error("not a string");
			return [...value];
		},
	);

const fallbackArbitrary: fc.Arbitrary<AnyRawText> = fc.record({
	rawText: fc.oneof(
		fc.constantFrom(undefined, null, "R&amp;D", 0),
		fc.array(fc.string(), { maxLength: 2 }),
		fc.record(
			{
				text: fc.oneof(
					fc.constantFrom(undefined, null, 1),
					fc.array(fc.string(), { maxLength: 2 }),
				),
				facets: fc.array(facetLikeArbitrary, { maxLength: 2 }),
				display_text_range: fc.tuple(fc.nat(9), fc.nat(9)),
			},
			{ requiredKeys: [] },
		),
	),
	text: fc.oneof({ weight: 3, arbitrary: fallbackTextArbitrary }, fc.anything()),
});

const PADDED_TEXT = " \n hi 😀\u3000";

oracleProperty({
	id: "x-post-text/fallback-text",
	law: {
		statement:
			"For every status whose raw_text is missing or has no string text, toXPostSnapshot(status).text is one plain part holding status.text with its leading and trailing whitespace dropped when status.text is a string that is not all whitespace, and no parts otherwise.",
		authority: `src/plugins/x-post/post.ts toTextParts; ${DECISION_OVERLAPS}`,
		limits:
			"Whitespace is what String.prototype.trim drops. The text is used as given: HTML entities in it are not decoded.",
	},
	owns: ["src/plugins/x-post/post.ts#toTextParts"],
	histories: {
		arbitrary: fallbackArbitrary,
		runs: 200,
		fixedSeeds: [20261204],
		states: [PADDED, BLANK, NOT_STRING, RAW_WITHOUT_TEXT],
		// 生成した値（fc.anything の値）は取り戻せないことがあるので、raw_text が無い形に置き換える
		constructed: [
			{
				name: PADDED,
				enters: [PADDED],
				build: (): AnyRawText => ({ rawText: undefined, text: PADDED_TEXT }),
			},
			{
				name: BLANK,
				enters: [BLANK],
				build: (): AnyRawText => ({ rawText: null, text: " \n\t" }),
			},
			{
				name: NOT_STRING,
				enters: [NOT_STRING],
				build: (): AnyRawText => ({ rawText: "R&amp;D", text: 42 }),
			},
			{
				name: RAW_WITHOUT_TEXT,
				enters: [RAW_WITHOUT_TEXT, PADDED],
				build: (): AnyRawText => ({
					rawText: { text: null, facets: [], display_text_range: [0, 2] },
					text: " hi ",
				}),
			},
		],
		fixed: [{ name: "padded text", history: { rawText: undefined, text: PADDED_TEXT } }],
	},
	model: ({ text }) =>
		typeof text === "string" && text.trim() !== "" ? [{ text: text.trim() }] : [],
	reached: ({ rawText, text }) => [
		...(typeof text !== "string" ? [NOT_STRING] : []),
		...(typeof text === "string" && text.trim() === "" ? [BLANK] : []),
		...(typeof text === "string" && text.trim() !== "" && text.trim() !== text ? [PADDED] : []),
		...(typeof rawText === "object" && rawText !== null && !Array.isArray(rawText)
			? [RAW_WITHOUT_TEXT]
			: []),
	],
	driver: ({ rawText, text }, observe) =>
		observeSnapshot(rawText, observe, "text", statusWith(rawText, text)),
	check: (_history, observations, expected) =>
		thrown(observations, FALLBACK) ??
		differs("text", FALLBACK, valueAt(observations, "text"), expected) ??
		pass,
	calibrations: [
		{
			name: "the fallback text is not trimmed",
			law: FALLBACK,
			history: { fixed: "padded text" },
			corrupt: (trace) =>
				trace.map((observation) =>
					observation.checkpoint === "text"
						? { ...observation, value: [{ text: PADDED_TEXT }] }
						: observation,
				),
		},
	],
});
