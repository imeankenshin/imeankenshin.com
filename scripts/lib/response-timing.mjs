// A HIT replays the original Server-Timing header. Only interpret it on a MISS.
export function classifyResponse({ status, cache, serverTiming }) {
	if (status !== 200) return "error";
	if (cache === "HIT") return "hit";
	if (cache !== "MISS") return "other";
	if (/(?:^|,)\s*rt\.db;/.test(serverTiming)) return "missWithInit";
	if (/(?:^|,)\s*rt;dur=0(?:\.0+)?(?:;|,|$)/.test(serverTiming)) return "missWarm";
	return "missUnknown";
}

export function distribution(samples) {
	const sorted = samples.map((s) => s.ttfbMs).toSorted((a, b) => a - b);
	const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
	return {
		samples: sorted.length,
		p50Ms: percentile(0.5),
		p95Ms: percentile(0.95),
		maxMs: sorted.at(-1),
	};
}
