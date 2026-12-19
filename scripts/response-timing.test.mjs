import assert from "node:assert/strict";
import test from "node:test";
import { classifyResponse, distribution } from "./lib/response-timing.mjs";

test("only attribute EmDash startup to a confirmed miss", () => {
	const sample = {
		status: 200,
		cache: "MISS",
		serverTiming: 'rt;dur=100;desc="Runtime init", rt.db;dur=80',
	};
	assert.equal(classifyResponse(sample), "missWithInit");
	assert.equal(classifyResponse({ ...sample, cache: "HIT" }), "hit");
	assert.equal(classifyResponse({ ...sample, cache: "BYPASS" }), "other");
	assert.equal(classifyResponse({ ...sample, status: 503 }), "error");
});

const classify = (serverTiming) => classifyResponse({ status: 200, cache: "MISS", serverTiming });
test("distinguish zero runtime init from missing or ambiguous instrumentation", () => {
	assert.equal(classify('rt;dur=0;desc="Runtime init", render;dur=20'), "missWarm");
	assert.equal(classify("rt;dur=0, rt.db;dur=0"), "missWithInit");
	assert.equal(classify("rt;dur=0.5"), "missUnknown");
	assert.equal(classify(null), "missUnknown");
});

test("use nearest rank for the p50 and p95 budgets", () => {
	const samples = [1251, 707, 226, 219, 240, 250].map((ttfbMs) => ({ ttfbMs }));
	assert.deepEqual(distribution(samples), { samples: 6, p50Ms: 240, p95Ms: 1251, maxMs: 1251 });
});
