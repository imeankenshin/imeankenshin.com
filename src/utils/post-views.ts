// セッションと衝突しない固定キーに、記事別の集計だけを保存する。
const key = "analytics:post-views:total";
const day = 86_400_000;
const query = `
	query PostViews($account: string!, $start: Time!, $end: Time!) {
		viewer {
			accounts(filter: { accountTag: $account }) {
				rumPageloadEventsAdaptiveGroups(
					limit: 10000
					orderBy: [count_DESC]
					filter: {
						datetime_geq: $start
						datetime_lt: $end
						requestHost: "imeankenshin.com"
						requestPath_like: "/posts/%"
					}
				) {
					count
					dimensions { requestPath }
				}
			}
		}
	}
`;

type Row = { count: number; dimensions: { requestPath: string } };
type Result = {
	errors?: unknown[];
	data?: { viewer?: { accounts?: { rumPageloadEventsAdaptiveGroups: Row[] }[] } };
};

type Snapshot = { start: number; end: number; counts: Record<string, number> };

export async function refreshPostViews(
	store: KVNamespace,
	account: string,
	token: string,
	scheduledTime: number,
) {
	// 直近の計測データが反映されるまで 1 時間の余裕を設ける。
	const end = scheduledTime - 3_600_000;
	const previous = await store.get<Snapshot>(key, "json");
	if (previous && previous.end >= end) return;

	// 初回は Cloudflare の保持期間（6 か月）内で、最大 7 日ずつさかのぼる。
	const earliest = scheduledTime - 179 * day;
	const start = previous?.start ?? earliest;
	const counts = new Map(Object.entries(previous?.counts ?? {}));
	let cursor = previous?.end ?? start;
	if (cursor < earliest) {
		console.warn("Web Analytics の取得可能期間を超えたため、累計 PV に欠損があります");
		cursor = earliest;
	}
	while (cursor < end) {
		const until = Math.min(cursor + 7 * day, end);
		await addPostViews(counts, account, token, cursor, until);
		cursor = until;
	}

	// 全期間の取得に成功した時だけ、累計と次回の開始位置を一緒に更新する。
	const snapshot: Snapshot = { start, end, counts: Object.fromEntries(counts) };
	await store.put(key, JSON.stringify(snapshot));
}

async function addPostViews(
	counts: Map<string, number>,
	account: string,
	token: string,
	start: number,
	end: number,
) {
	const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			query,
			variables: {
				account,
				start: new Date(start).toISOString(),
				end: new Date(end).toISOString(),
			},
		}),
	});
	if (!response.ok) throw new Error(`Web Analytics HTTP ${response.status}`);
	const result: Result = await response.json();
	const rows = result.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups;
	if (result.errors?.length || !Array.isArray(rows)) {
		throw new Error("Web Analytics の記事別 PV を取得できませんでした");
	}

	if (rows.length === 10000) throw new Error("Web Analytics の集計上限に達しました");
	for (const { dimensions, count } of rows) {
		if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid page view count");
		let path: string;
		try {
			path = decodeURIComponent(dimensions.requestPath).replace(/\/$/, "");
		} catch {
			continue;
		}
		if (/^\/posts\/[^/]+$/.test(path)) counts.set(path, (counts.get(path) ?? 0) + count);
	}
}

export type PostViews = { count: number; since: string };

// 一覧でも KV の読み取りは 1 回だけにする。
export async function getPostViews(store: KVNamespace, slugs: string[]) {
	const views = new Map<string, PostViews>();
	try {
		const snapshot = await store.get<Snapshot>(key, "json");
		if (!snapshot) return views;
		const since = new Date(snapshot.start).toISOString().slice(0, 10);
		for (const slug of slugs) {
			const count = snapshot.counts[`/posts/${slug}`];
			if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
				views.set(slug, { count, since });
			}
		}
	} catch {
		// KV の障害で記事の表示を止めない。
	}
	return views;
}
