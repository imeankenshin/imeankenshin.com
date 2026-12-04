/**
 * 保存時に「Xのポスト」ブロックへスナップショットを付ける処理（plugin.ts の content:beforeSave）。
 *
 * - 今の URL のポストのスナップショットを持っているブロックはそのまま。取得はポストごとに 1 回だけ
 * - 取得結果はプラグインの KV にも保存する。エディタが post を持たないまま保存し直しても取り直さない
 * - 同じポストを同時に取得しないよう、KV に「取得中」の印を付けてから取得する（保存が重なったとき）
 * - 取得に失敗したブロックは post 無しで保存し（URL だけで表示）、次の保存でまた取得する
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
	set(key: string, value: unknown): Promise<void>;
}

/** ポストのスナップショットを返す。KV に無ければ取得する。取れなければ null */
export type XPostSnapshotSource = (id: string) => Promise<XPostSnapshot | null>;

/** 「取得中」の印が残っていても、これより古ければ取得が止まったとみなす */
export const FETCH_LOCK_TTL_MS = 30_000;
/**
 * ほかの保存が取得しているとき、待つ上限。取得の上限（FETCH_TIMEOUT_MS）より長くし、
 * 取得が間に合えば必ずその結果を使う。hook の timeout（plugin.ts）にはこれと取得の分が収まるようにする
 */
export const FETCH_WAIT_MS = FETCH_TIMEOUT_MS + 2000;
const FETCH_WAIT_INTERVAL_MS = 250;

const snapshotKey = (id: string) => `post:${id}`;
const lockKey = (id: string) => `fetching:${id}`;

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
	const readCached = async (id: string) => {
		const cached = readXPostSnapshot(await kv.get(snapshotKey(id)).catch(() => null));
		return cached?.id === id ? cached : null;
	};

	/** 「取得中」の印を付ける。付けたら revision、ほかが取得中なら null、KV が使えなければ undefined */
	const claim = async (id: string): Promise<string | null | undefined> => {
		try {
			const current = await kv.getVersioned<{ at?: unknown }>(lockKey(id));
			const at = current?.value?.at;
			if (current && typeof at === "number" && now() - at < FETCH_LOCK_TTL_MS) return null;
			const result = await kv.compareAndSet(lockKey(id), current?.revision ?? null, {
				at: now(),
			});
			return result.applied ? result.revision : null;
		} catch {
			// KV が使えないときは調整せずに取得する（保存は止めない）
			return undefined;
		}
	};

	return async (id) => {
		const cached = await readCached(id);
		if (cached) return cached;

		const revision = await claim(id);
		if (revision === null) {
			// ほかの保存が取得している。印が消える（取得が終わる）のを待って、その結果を使う
			const deadline = now() + FETCH_WAIT_MS;
			while (now() < deadline) {
				await sleep(FETCH_WAIT_INTERVAL_MS);
				if (!(await kv.get(lockKey(id)).catch(() => null))) break;
			}
			return readCached(id);
		}
		try {
			// 印を付けるまでの間に、ほかの保存が取得を終えていることがある
			const raced = await readCached(id);
			if (raced) return raced;
			const snapshot = await fetchXPostSnapshot(id, fetch);
			if (snapshot) await kv.set(snapshotKey(id), snapshot).catch(() => {});
			else onFetchFailure(id);
			return snapshot;
		} finally {
			if (revision) await kv.compareAndDelete(lockKey(id), revision).catch(() => {});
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
