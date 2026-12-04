/**
 * 保存時に「Xのポスト」ブロックへスナップショットを付ける処理（plugin.ts の content:beforeSave）。
 *
 * - 今の URL のポストのスナップショットを持っているブロックはそのまま。取得はポストごとに 1 回だけ
 * - 取得結果はプラグインの KV にも保存する。エディタが post を持たないまま保存し直しても取り直さない
 * - 同じポストを同時に取得しないよう、KV に「取得中」の印を付けてから取得する（保存が重なったとき）
 * - 取得に失敗したブロックは post 無しで保存し（URL だけで表示）、次の保存でまた取得する
 *   （失敗した取得と同時に進んでいた保存は、取り直さない）
 */
import {
	FETCH_TIMEOUT_MS,
	X_POST_BLOCK_TYPE,
	fetchXPostSnapshot,
	parseXPostId,
	readXPostSnapshot,
	type XPostSnapshot,
} from "./post.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** 使う分だけの KV（EmDash の ctx.kv） */
export interface XPostKV {
	get<T>(key: string): Promise<T | null>;
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: true; revision: string } | { applied: false }>;
	compareAndDelete(key: string, expectedRevision: string): Promise<{ applied: boolean }>;
}

/** ポストのスナップショットを返す。KV に無ければ取得する。取れなければ null */
export type XPostSnapshotSource = (id: string) => Promise<XPostSnapshot | null>;

/** 「取得中」の印が残っていても、これより古ければ取得が止まったとみなす */
export const FETCH_LOCK_TTL_MS = 30_000;
/**
 * ほかの保存が取得しているとき、待つ上限。取得の上限（FETCH_TIMEOUT_MS）より長くし、
 * 取得が間に合えば必ずその結果を使う
 */
export const FETCH_WAIT_MS = FETCH_TIMEOUT_MS + 2000;
/**
 * 保存を始めてから、待つ・取得するのに使える時間の合計。待っている間にほかの保存が止まった取得を
 * 引き継いだら、その取得も待つ。自分で引き継いで取得するときも、取得はこの時間までに打ち切る
 */
export const FETCH_WAIT_LIMIT_MS = FETCH_WAIT_MS + FETCH_TIMEOUT_MS;
/**
 * KV の読み書きも含めた、1 つのポストにかける時間の上限。hook の timeout（plugin.ts の 20 秒）より短くする。
 * 超えると hook の結果がまるごと捨てられ、ほかのポストのスナップショットも保存されない
 */
export const SOURCE_TIME_LIMIT_MS = FETCH_WAIT_LIMIT_MS + 1000;
const FETCH_WAIT_INTERVAL_MS = 250;

const snapshotKey = (id: string) => `post:${id}`;
const lockKey = (id: string) => `fetching:${id}`;
const FAILED = "failed";

/** KV の操作を endAt（now の時刻）までで打ち切る。打ち切ったら KV のエラーと同じく reject する */
function boundedKV(kv: XPostKV, endAt: number, now: () => number): XPostKV {
	const bounded = <T>(operation: () => Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("KV took too long")),
				Math.max(endAt - now(), 0),
			);
			operation()
				.then(resolve, reject)
				.finally(() => clearTimeout(timer));
		});
	return {
		get: (key) => bounded(() => kv.get(key)),
		getVersioned: (key) => bounded(() => kv.getVersioned(key)),
		compareAndSet: (key, expected, value) => bounded(() => kv.compareAndSet(key, expected, value)),
		compareAndDelete: (key, expected) => bounded(() => kv.compareAndDelete(key, expected)),
	};
}

/** KV と FxTwitter からスナップショットを取り出す */
export function createXPostSnapshotSource(
	kv: XPostKV,
	fetch: Fetch,
	{
		now = () => Date.now(),
		sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		onFetchFailure = (_id: string) => {},
	} = {},
): XPostSnapshotSource {
	return async (id) => {
		// 同時に進んでいた取得が失敗したら、この保存では取り直さない（この後に始まる保存は取り直す）
		const startedAt = now();
		// 待つ・取得するのはここまで。KV の読み書きは SOURCE_TIME_LIMIT_MS で打ち切る
		const limit = startedAt + FETCH_WAIT_LIMIT_MS;
		const store = boundedKV(kv, startedAt + SOURCE_TIME_LIMIT_MS, now);

		const readCached = async () => {
			const cached = readXPostSnapshot(await store.get(snapshotKey(id)).catch(() => null));
			return cached?.id === id ? cached : null;
		};

		/**
		 * 取得したスナップショットを KV に置く。先にほかの保存が置いていたら、それを使う
		 * （止まったとみなした取得が後から終わっても、引き継いだ取得の結果を上書きしない）
		 */
		const publish = async (snapshot: XPostSnapshot) => {
			try {
				const current = await store.getVersioned(snapshotKey(id));
				const existing = readXPostSnapshot(current?.value);
				if (existing?.id === id) return existing;
				const result = await store.compareAndSet(
					snapshotKey(id),
					current?.revision ?? null,
					snapshot,
				);
				return result.applied ? snapshot : ((await readCached()) ?? snapshot);
			} catch {
				return snapshot;
			}
		};

		/**
		 * 印の状態。取得に失敗したら、印は消さずに「失敗」にして失敗した日時を残す。
		 * active は取得中であること。取得中でない印（失敗・古い印・期限の過ぎた印）は付け直してよい
		 */
		const readLock = async () => {
			const current = await store.getVersioned<{ at?: unknown; until?: unknown; failed?: unknown }>(
				lockKey(id),
			);
			if (!current) return null;
			const { at, until } = current.value ?? {};
			const age = typeof at === "number" ? now() - at : Number.POSITIVE_INFINITY;
			const failed = current.value?.failed === true;
			const expired = typeof until === "number" && now() >= until;
			return {
				revision: current.revision,
				at: typeof at === "number" ? at : Number.NEGATIVE_INFINITY,
				failed,
				active: !failed && !expired && age < FETCH_LOCK_TTL_MS,
			};
		};

		/**
		 * 印を付け直す。付けたら revision、ほかが付け直していたら null。
		 * 印の期限（until）はこの保存が取得を打ち切る時刻。KV の書き込みが打ち切った後に反映されて
		 * revision を受け取れず印を外せなくても、期限が過ぎればほかの保存が引き継げる
		 */
		const replaceLock = (expectedRevision: string | null) =>
			store
				.compareAndSet(lockKey(id), expectedRevision, { at: now(), until: limit })
				.then((result) => (result.applied ? result.revision : null));

		/**
		 * 「取得中」の印を付ける。付けたら revision、ほかが取得中なら null、
		 * この保存が始まった後に取得が失敗していたら "failed"、KV が使えなければ undefined。
		 * 同じミリ秒の失敗は、この保存より前とみなして取り直す（取り直しが 1 回増えるだけで済む）
		 */
		const claim = async (): Promise<string | null | undefined> => {
			try {
				const lock = await readLock();
				if (lock?.failed && lock.at > startedAt) return FAILED;
				if (lock?.active) return null;
				return await replaceLock(lock?.revision ?? null);
			} catch {
				// KV が使えないときは調整せずに取得する（保存は止めない）
				return undefined;
			}
		};

		const cached = await readCached();
		if (cached) return cached;
		// 取得に使える時間が残っていなければ、印も付けない
		if (now() >= limit) return null;

		let revision = await claim();
		if (revision === FAILED) return null;
		if (revision === null) {
			// ほかの保存が取得している。印が消える（取得が終わる）のを待って、その結果を使う。
			// 待っている間に印が古くなった（取得が止まった）ときは、代わりに取得する
			let deadline = Math.min(now() + FETCH_WAIT_MS, limit);
			let watching: string | undefined;
			// ほかの保存が新しく取得を始めたら、その取得が終わるまで待つ（合計は limit まで）
			const waitForNewFetch = () => {
				deadline = Math.max(deadline, Math.min(now() + FETCH_WAIT_MS, limit));
			};
			while (revision === null && now() < deadline) {
				await sleep(FETCH_WAIT_INTERVAL_MS);
				const lock = await readLock().catch(() => null);
				// 取得中の印を見た後に「失敗」になったので、待っている間の取得が失敗した。取り直さない
				if (!lock || lock.failed) return readCached();
				if (lock.active) {
					// 別の取得の印に変わった（ほかの保存が止まった取得を引き継いだ）
					if (watching !== undefined && watching !== lock.revision) waitForNewFetch();
					watching = lock.revision;
					continue;
				}
				// 見た印のまま付け直す。その間にほかの保存が引き継いでいたら、取り直さずにその取得を待つ。
				// KV が使えなかったときは待つ時間を延ばさない
				const replaced = await replaceLock(lock.revision).catch(() => undefined);
				if (replaced === null) waitForNewFetch();
				revision = replaced ?? null;
			}
			if (revision === null) return readCached();
		}
		let snapshot: XPostSnapshot | null = null;
		try {
			// 印を付けるまでの間に、ほかの保存が取得を終えていることがある
			snapshot = await readCached();
			if (snapshot) return snapshot;
			// 待った後に引き継いだときも、待った時間と合わせて limit までに終える。残っていなければ取得しない
			const budget = Math.min(FETCH_TIMEOUT_MS, limit - now());
			snapshot = budget > 0 ? await fetchXPostSnapshot(id, fetch, budget) : null;
			if (snapshot) snapshot = await publish(snapshot);
			else onFetchFailure(id);
			return snapshot;
		} finally {
			if (revision) {
				const release = snapshot
					? store.compareAndDelete(lockKey(id), revision)
					: store.compareAndSet(lockKey(id), revision, { at: now(), failed: true });
				await release.catch(() => {});
			}
		}
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isXPostBlock(block: unknown): block is Record<string, unknown> {
	return isRecord(block) && block._type === X_POST_BLOCK_TYPE;
}

/** ブロックが持っている、今の URL のポストのスナップショット。無い・壊れている・別のポストなら null */
function currentSnapshot(block: Record<string, unknown>, id: string | null) {
	const stored = readXPostSnapshot(block.post);
	return id && stored?.id === id ? stored : null;
}

/**
 * 保存する本文の「Xのポスト」ブロックにスナップショットを付ける。
 * content はフィールドの値。Portable Text の配列を探す。変更が無ければ undefined を返す。
 *
 * - 今の URL のポストのスナップショットを持っているブロックはそのまま（KV も見ない）
 * - 持っていないブロックは、KV か FxTwitter から付ける。同じポストは 1 回だけ取り出す
 * - URL を変えて取れなかったブロックは、古いスナップショットを外して URL だけで表示する
 */
export async function attachXPostSnapshots(
	content: Record<string, unknown>,
	source: XPostSnapshotSource,
): Promise<Record<string, unknown> | undefined> {
	const fields = Object.entries(content).filter(
		(entry): entry is [string, unknown[]] => Array.isArray(entry[1]) && entry[1].some(isXPostBlock),
	);
	if (fields.length === 0) return undefined;

	const needed = new Set<string>();
	for (const [, value] of fields) {
		for (const block of value) {
			if (!isXPostBlock(block)) continue;
			const id = parseXPostId(block.id);
			if (id && !currentSnapshot(block, id)) needed.add(id);
		}
	}
	const loaded = new Map<string, XPostSnapshot | null>();
	await Promise.all(
		[...needed].map(async (id) => loaded.set(id, await source(id).catch(() => null))),
	);

	let changed = false;
	const next: Record<string, unknown> = { ...content };
	for (const [field, value] of fields) {
		let fieldChanged = false;
		const updated = value.map((block) => {
			if (!isXPostBlock(block)) return block;
			const id = parseXPostId(block.id);
			// 持っているものはそのまま使う。値は検証済みのものに置き換える（壊れた部分を落とす）
			const snapshot = currentSnapshot(block, id) ?? (id ? loaded.get(id) : null);
			const { post: _post, ...rest } = block;
			const rebuilt = snapshot ? { ...rest, post: snapshot } : rest;
			if (canonicalJson(rebuilt) === canonicalJson(block)) return block;
			fieldChanged = true;
			return rebuilt;
		});
		if (fieldChanged) {
			next[field] = updated;
			changed = true;
		}
	}
	return changed ? next : undefined;
}

/** エディタはキーの順序を変えるので、順序によらず比べる */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		isRecord(item)
			? Object.fromEntries(
					Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: item,
	);
}
