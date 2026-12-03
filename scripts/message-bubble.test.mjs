import assert from "node:assert/strict";
import test from "node:test";
import { toAvatarSrc, toMessageSide } from "../src/plugins/message-bubble/message.ts";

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
	assert.equal(toAvatarSrc("javascript:alert(1)"), null);
	assert.equal(toAvatarSrc("data:image/png;base64,AAAA"), null);
	assert.equal(toAvatarSrc("a.png"), null);
	assert.equal(toAvatarSrc(""), null);
	assert.equal(toAvatarSrc(undefined), null);
});
