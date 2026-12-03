import assert from "node:assert/strict";
import test from "node:test";
import {
	extractMessageBubbleText,
	toAvatarSrc,
	toMessageSide,
} from "../src/plugins/message-bubble/message.ts";

test("unknown sides fall back to the left", () => {
	assert.equal(toMessageSide("left"), "left");
	assert.equal(toMessageSide("right"), "right");
	assert.equal(toMessageSide("center"), "left");
	assert.equal(toMessageSide("toString"), "left");
	assert.equal(toMessageSide(undefined), "left");
});

test("avatars accept site paths and http(s) URLs only", () => {
	assert.equal(toAvatarSrc(" /_emdash/api/media/file/a.png "), "/_emdash/api/media/file/a.png");
	assert.equal(toAvatarSrc("https://example.com/a.png"), "https://example.com/a.png");
	assert.equal(toAvatarSrc("//evil.example/a.png"), null);
	assert.equal(toAvatarSrc("/\\evil.example/a.png"), null);
	// ブラウザは URL 中のタブ・改行を取り除くので、"//evil.example" と同じになる
	assert.equal(toAvatarSrc("/\t/evil.example/a.png"), null);
	assert.equal(toAvatarSrc("/\n/evil.example/a.png"), null);
	assert.equal(toAvatarSrc("/\r\n/evil.example/a.png"), null);
	// ".." を解決すると "//evil.example" が残る
	assert.equal(toAvatarSrc("/x/..//evil.example/a.png"), null);
	assert.equal(toAvatarSrc("/x/../\\evil.example/a.png"), null);
	assert.equal(toAvatarSrc("/./\t/evil.example/a.png"), null);
	// 通常のパスの ".." は解決して使う
	assert.equal(toAvatarSrc("/a/../b.png"), "/b.png");
	assert.equal(toAvatarSrc("javascript:alert(1)"), null);
	assert.equal(toAvatarSrc("data:image/png;base64,AAAA"), null);
	assert.equal(toAvatarSrc("a.png"), null);
	assert.equal(toAvatarSrc(""), null);
	assert.equal(toAvatarSrc(undefined), null);
});

test("bubble text is collected for the reading time", () => {
	const content = [
		{ _type: "block", children: [{ _type: "span", text: "段落" }] },
		{ _type: "messageBubble", side: "left", text: " こんにちは " },
		{ _type: "messageBubble", side: "right", text: "" },
		{ _type: "messageBubble", side: "right" },
		{ _type: "messageBubble", side: "right", text: "やあ" },
		null,
	];
	assert.equal(extractMessageBubbleText(content), "こんにちは\nやあ");
	assert.equal(extractMessageBubbleText(undefined), "");
});
