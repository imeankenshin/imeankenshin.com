import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { classifyResponse, distribution } from "./lib/response-timing.mjs";

// Default to repeated GETs of the same URL. Opt in to a new cache key per pair.
const paired = process.env.PERF_PAIRS === "1";
const url = new URL(process.argv[2] ?? "https://imeankenshin.com/");
const count = Number(process.env.SAMPLES ?? 10);
const budget = Number(process.env.MAX_P95_MS ?? 500);
if (!Number.isInteger(count) || count < 1 || !Number.isFinite(budget) || budget <= 0) {
	throw new Error("SAMPLES must be a positive integer; MAX_P95_MS must be positive");
}
function measure(target) {
	const output = execFileSync(
		"curl",
		[
			"--silent",
			"--show-error",
			"--max-time",
			"20",
			"--dump-header",
			"-",
			"--output",
			"/dev/null",
			"--write-out",
			'\n{"status":%{http_code},"ttfb":%{time_starttransfer},"tls":%{time_appconnect},"total":%{time_total}}',
			target.href,
		],
		{ encoding: "utf8" },
	);
	const lines = output.trim().split(/\r?\n/);
	const timing = JSON.parse(lines.pop());
	const headers = new Headers();
	for (const line of lines) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.set(line.slice(0, colon), line.slice(colon + 1).trim());
	}
	return {
		status: timing.status,
		ttfbMs: Math.round(timing.ttfb * 1000),
		// Includes transport after TLS, placement, Worker startup, and rendering.
		afterTlsMs: Math.round((timing.ttfb - timing.tls) * 1000),
		cache: headers.get("cf-cache-status"),
		age: headers.get("age"),
		colo: headers.get("cf-ray")?.split("-").at(-1),
		placement: headers.get("cf-placement"),
		serverTiming: headers.get("server-timing"),
	};
}

const samples = [];
for (let i = 0; i < count; i++) {
	const target = new URL(url);
	if (paired) target.searchParams.append("utm_source", "perf-" + randomUUID());
	for (let attempt = 0; attempt < (paired ? 2 : 1); attempt++) {
		const sample = measure(target);
		samples.push(sample);
		console.log(
			JSON.stringify({ sample: samples.length, ...(paired && { pair: i + 1 }), ...sample }),
		);
	}
}

// A fast repeat must never mask a slow first request in the budget check.
const first = paired ? samples.filter((_, index) => index % 2 === 0) : samples;
const stats = distribution(first);
const summary = {
	url: url.href,
	...stats,
	...(paired && {
		byResponse: Object.fromEntries(
			Object.entries(Object.groupBy(samples, classifyResponse)).map(([name, group]) => [
				name,
				distribution(group),
			]),
		),
	}),
	budgetMs: budget,
	pass:
		samples.every((s) => s.status === 200) &&
		stats.p95Ms <= budget &&
		(!paired || first.every((s) => s.cache === "MISS")),
};
console.log(JSON.stringify({ summary }));
if (!summary.pass) process.exitCode = 1;
