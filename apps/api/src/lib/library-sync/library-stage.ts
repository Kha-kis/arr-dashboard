import Database from "better-sqlite3";
import type { LibraryItemType } from "../prisma.js";

/** Only ARR-owned columns. Never round-trip a complete cache row over backfill writes. */
export interface StagedItem {
	arrItemId: number;
	itemType: LibraryItemType;
	title: string;
	titleSlug: string | null;
	sortTitle: string | null;
	year: number | null;
	monitored: boolean;
	hasFile: boolean;
	status: string | null;
	qualityProfileId: number | null;
	qualityProfileName: string | null;
	sizeOnDisk: bigint;
	cutoffUnmet: boolean;
	arrAddedAt: Date | null;
	arrUpdatedAt: Date | null;
	data: string;
	clearCorrelation: boolean;
	triggerLabels: boolean;
}

export interface FormerItem {
	id: string;
	cachedAt: Date;
	hasFile: boolean;
	monitored: boolean;
	infoHash: string | null;
	infoHashSource: string | null;
	// Large artist and book payloads stay off the read path. For these
	// services keep the version guard instead of comparing the entire JSON.
	data?: string;
	updatedAt?: Date;
}

interface Saved {
	id: string;
	modified: number | null;
	captured: number;
	downloaded: number;
	monitored: number;
	hash: string | null;
	source: string | null;
	old: string | null;
}

function prior(row: Saved): FormerItem {
	return {
		id: row.id,
		cachedAt: new Date(row.captured),
		hasFile: row.downloaded === 1,
		monitored: row.monitored === 1,
		infoHash: row.hash,
		infoHashSource: row.source,
		...(row.old === null ? { updatedAt: new Date(row.modified!) } : { data: row.old }),
	};
}

export interface PublicationRow extends StagedItem {
	former?: FormerItem;
}

const PAGE_SIZE = 100;

/**
 * One private spill file per stream. SQLite owns the unlinked temporary file.
 * No process can adopt an abandoned stage, including after a crash. No SQL
 * connection to the application is held while collecting or validating data.
 * Fail the attempt on space exhaustion, including our 1 GiB per-stream ceiling.
 */
export class LibraryStage {
	private readonly db = new Database("");
	private readonly seed;
	private readonly lookup;
	private readonly insert;
	private readonly attach;
	private count = 0;

	constructor() {
		try {
			this.db.exec(`PRAGMA page_size=4096;
			PRAGMA cache_size=-4096;
			PRAGMA max_page_count=262144;
			PRAGMA journal_mode=OFF;
			CREATE TABLE prior (
				arrId INTEGER, kind TEXT, id TEXT NOT NULL, modified INTEGER, captured INTEGER,
				downloaded INTEGER, monitored INTEGER, hash TEXT, source TEXT, old TEXT,
				PRIMARY KEY(arrId,kind)
			) WITHOUT ROWID;
			CREATE TABLE incoming (
				seq INTEGER PRIMARY KEY, arrId INTEGER, kind TEXT, body TEXT NOT NULL, ready INTEGER, UNIQUE(arrId,kind)
			)`);
			this.seed = this.db.prepare("INSERT INTO prior VALUES (?,?,?,?,?,?,?,?,?,?)");
			this.lookup = this.db.prepare<[number, string], Saved>(
				"SELECT * FROM prior WHERE arrId=? AND kind=?",
			);
			this.insert = this.db.prepare(
				"INSERT INTO incoming(arrId,kind,body,ready) VALUES (?,?,?,?) ON CONFLICT (arrId,kind) DO NOTHING",
			);
			this.attach = this.db.prepare<
				[],
				{ body: string } & (Saved | { id: null })
			>(`SELECT i.body,p.* FROM incoming i
				LEFT JOIN prior p ON p.arrId=i.arrId AND p.kind=i.kind ORDER BY i.seq`);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}
	remember(row: FormerItem & { arrItemId: number; itemType: string }) {
		this.seed.run(
			row.arrItemId,
			row.itemType,
			row.id,
			row.updatedAt?.getTime() ?? null,
			row.cachedAt?.getTime() ?? null,
			Number(row.hasFile),
			Number(row.monitored),
			row.infoHash ?? null,
			row.infoHashSource ?? null,
			row.data ?? null,
		);
	}
	former(arrId: number, kind: string): FormerItem | undefined {
		const row = this.lookup.get(arrId, kind);
		return row && prior(row);
	}
	add(item: StagedItem) {
		const body = JSON.stringify({ ...item, sizeOnDisk: item.sizeOnDisk.toString() });
		if (
			this.insert.run(item.arrItemId, item.itemType, body, Number(item.triggerLabels)).changes !== 1
		)
			throw new Error("Provider library contains a duplicate identity");
		this.count++;
	}
	get size() {
		return this.count;
	}
	get bytes() {
		return Number(this.db.pragma("page_count", { simple: true })) * 4096;
	}
	*batches(): Generator<PublicationRow[]> {
		let rows: PublicationRow[] = [];
		for (const row of this.attach.iterate()) {
			const item = JSON.parse(row.body) as StagedItem;
			rows.push({
				...item,
				sizeOnDisk: BigInt(item.sizeOnDisk),
				arrAddedAt: item.arrAddedAt ? new Date(item.arrAddedAt) : null,
				arrUpdatedAt: item.arrUpdatedAt ? new Date(item.arrUpdatedAt) : null,
				former: row.id === null ? undefined : prior(row),
			});
			if (rows.length === PAGE_SIZE) {
				yield rows;
				rows = [];
			}
		}
		if (rows.length) yield rows;
	}
	*labels(): Generator<StagedItem & { formerId: string }> {
		const ready = this.db.prepare<
			[],
			{ body: string; id: string }
		>(`SELECT i.body,p.id FROM incoming i
			INNER JOIN prior p ON p.arrId=i.arrId AND p.kind=i.kind WHERE i.ready=1 ORDER BY i.seq`);
		for (const row of ready.iterate()) yield { ...JSON.parse(row.body), formerId: row.id };
	}
	*removals() {
		const query = this.db.prepare<[], Saved>(`SELECT p.* FROM prior p
			WHERE NOT EXISTS(SELECT 1 FROM incoming i WHERE i.arrId=p.arrId AND i.kind=p.kind) ORDER BY p.arrId,p.kind`);
		let group: FormerItem[] = [];
		for (const row of query.iterate()) {
			group.push(prior(row));
			if (group.length === PAGE_SIZE) {
				yield group;
				group = [];
			}
		}
		if (group.length) yield group;
	}
	close() {
		this.db.close();
	}
}
