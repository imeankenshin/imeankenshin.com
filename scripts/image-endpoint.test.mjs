import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Exercise the installed endpoint with the Worker and Astro bindings stubbed.
const modules = new Map([
	[
		"cloudflare:workers",
		`export const env = { IMAGES: {
		input() { return this },
		transform() { return this },
		output({ format }) { return { response: () => new Response("converted", { headers: { "Content-Type": format } }) } }
	} }`,
	],
	["virtual:emdash/config", "export default {}"],
	["astro:assets", "export const imageConfig = {}"],
	[
		"@astrojs/cloudflare/image-transform-endpoint",
		"export const GET = () => { throw Error('unexpected delegation') }",
	],
]);
const hooks = registerHooks({
	resolve(name, context, next) {
		if (!modules.has(name)) return next(name, context);
		return {
			shortCircuit: true,
			url: "data:text/javascript," + encodeURIComponent(modules.get(name)),
		};
	},
});
const { GET } = await import("@emdash-cms/cloudflare/image-endpoint");
hooks.deregister();

function requestImage(extension, headers) {
	const url = new URL("https://example.org/_image?w=640&f=webp");
	url.searchParams.set("href", "https://example.org/_emdash/api/media/file/demo." + extension);
	const storage = {
		async download() {
			return {
				contentType: "image/" + extension,
				body: new Response("original").body,
				size: 8,
				lastModified: new Date(0),
			};
		},
	};
	return GET({ request: new Request(url, { headers }), locals: { emdash: { storage } } });
}

test("GIF bytes survive a WebP transform request unchanged", async () => {
	const response = await requestImage("gif");
	assert.equal(response.headers.get("Content-Type"), "image/gif");
	assert.equal(await response.text(), "original");
});

test("PNG still uses the Images binding", async () => {
	const response = await requestImage("png");
	assert.equal(response.headers.get("Content-Type"), "image/webp");
	assert.equal(await response.text(), "converted");
});

test("a cached WebP with the same upload date is replaced by the GIF", async () => {
	const response = await requestImage("gif", { "If-Modified-Since": new Date(0).toUTCString() });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Type"), "image/gif");
	assert.equal(response.headers.has("Last-Modified"), false);
	const etag = response.headers.get("ETag");
	assert.ok(etag);
	assert.equal((await requestImage("gif", { "If-None-Match": etag })).status, 304);
});
