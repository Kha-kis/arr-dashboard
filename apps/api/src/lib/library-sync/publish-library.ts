import { Prisma } from "../prisma.js";
import { encodeCanonicalSqliteDate } from "../sqlite-datetime.js";
import type { LibraryStage, PublicationRow } from "./library-stage.js";

type Provider = "sqlite" | "postgresql";

// SQLite 3.51 added jsonb_each. It keeps each nested object binary during
// projection, so the engine need not reparse a full item for every column.
// Check the actual destination once per publication, not the staging DB.
async function binaryProjection(tx: Prisma.TransactionClient) {
	const [row] = await tx.$queryRaw<{ version: string }[]>`SELECT sqlite_version() AS version`;
	const minor = /^3\.(\d+)\./.exec(row?.version ?? "")?.[1];
	return Number(minor) >= 51;
}

function updateInput(rows: PublicationRow[], provider: Provider, binary: boolean) {
	const stamp = (value: Date | null | undefined) =>
		value
			? provider === "sqlite"
				? encodeCanonicalSqliteDate(value.getTime(), false)
				: value.toISOString()
			: null;
	const data = JSON.stringify(
		rows.map(({ former, ...r }) => ({
			...r,
			formerId: former?.id,
			formerUpdate: stamp(former?.updatedAt),
			captured: stamp(former?.cachedAt),
			knownMonitor: former?.monitored,
			knownFile: former?.hasFile,
			knownData: former?.data,
			knownHash: former?.infoHash,
			knownSource: former?.infoHashSource,
			arrAddedAt: stamp(r.arrAddedAt),
			arrUpdatedAt: stamp(r.arrUpdatedAt),
			sizeOnDisk: r.sizeOnDisk.toString(),
		})),
	);
	if (provider === "postgresql")
		return Prisma.sql`jsonb_to_recordset(${data}::jsonb) AS batch(
		"formerId" text,"formerUpdate" timestamp,captured timestamp,
		"knownMonitor" boolean,"knownFile" boolean,"knownData" text,"knownHash" text,"knownSource" text,"arrItemId" integer,"itemType" text,
		title text,"titleSlug" text,"sortTitle" text,year integer,monitored boolean,
		"hasFile" boolean,status text,"qualityProfileId" integer,"qualityProfileName" text,
		"sizeOnDisk" bigint,"cutoffUnmet" boolean,"arrAddedAt" timestamp,"arrUpdatedAt" timestamp,
		data text,"clearCorrelation" boolean)`;
	const iterator = binary ? Prisma.sql`jsonb_each` : Prisma.sql`json_each`;
	return Prisma.sql`(SELECT
		value->>'formerId' AS "formerId",value->>'formerUpdate' AS "formerUpdate",
		value->>'captured' AS captured,value->>'knownFile' AS "knownFile",value->>'knownMonitor' AS "knownMonitor",
		value->>'knownData' AS "knownData",value->>'knownHash' AS "knownHash",value->>'knownSource' AS "knownSource",
		value->>'arrItemId' AS "arrItemId",value->>'itemType' AS "itemType",
		value->>'title' AS title,value->>'titleSlug' AS "titleSlug",value->>'sortTitle' AS "sortTitle",
		value->>'year' AS year,value->>'monitored' AS monitored,value->>'hasFile' AS "hasFile",
		value->>'status' AS status,value->>'qualityProfileId' AS "qualityProfileId",
		value->>'qualityProfileName' AS "qualityProfileName",CAST(value->>'sizeOnDisk' AS INTEGER) AS "sizeOnDisk",
		value->>'cutoffUnmet' AS "cutoffUnmet",value->>'arrAddedAt' AS "arrAddedAt",
		value->>'arrUpdatedAt' AS "arrUpdatedAt",value->>'data' AS data,
		value->>'clearCorrelation' AS "clearCorrelation" FROM ${iterator}(${data})) AS batch`;
}

/** One parameterized update per page. A missing or concurrently changed row rolls back every page. */
async function updateBatch(
	tx: Prisma.TransactionClient,
	rows: PublicationRow[],
	provider: Provider,
	instanceId: string,
	cachedAt: Date,
	binary: boolean,
) {
	const source = updateInput(rows, provider, binary);
	const captured =
		provider === "sqlite" ? encodeCanonicalSqliteDate(cachedAt.getTime(), false) : cachedAt;
	const modified =
		provider === "sqlite" ? encodeCanonicalSqliteDate(Date.now(), false) : new Date();
	// Keep the instance check while letting SQLite drive this join by the
	// bounded JSON batch and primary key. With the bare instanceId equality
	// SQLite can rescan the JSON for every item in a large library per batch.
	const count = await tx.$executeRaw(Prisma.sql`UPDATE "library_cache" AS current_row SET
		"title"=batch.title, "titleSlug"=batch."titleSlug", "sortTitle"=batch."sortTitle",
		"year"=batch.year, "monitored"=batch.monitored, "hasFile"=batch."hasFile",
		"status"=batch.status, "qualityProfileId"=batch."qualityProfileId",
		"qualityProfileName"=batch."qualityProfileName", "sizeOnDisk"=batch."sizeOnDisk",
		"cutoffUnmet"=batch."cutoffUnmet", "arrAddedAt"=batch."arrAddedAt",
		"arrUpdatedAt"=batch."arrUpdatedAt", "data"=batch.data,
		"cachedAt"=${captured}, "updatedAt"=${modified},
		"infoHash"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."infoHash" END,
		"infoHashSource"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."infoHashSource" END,
		"pathBackfillRetryAfter"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."pathBackfillRetryAfter" END,
		"torrentState"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."torrentState" END,
		"torrentRatio"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."torrentRatio" END,
		"torrentSyncedAt"=CASE WHEN batch."clearCorrelation" THEN NULL ELSE current_row."torrentSyncedAt" END
		FROM ${source}
		WHERE current_row."id"=batch."formerId" AND CAST(current_row."instanceId" AS TEXT)=${instanceId}
			AND current_row."arrItemId"=batch."arrItemId" AND CAST(current_row."itemType" AS TEXT)=batch."itemType"
			AND current_row."cachedAt"=batch.captured
			AND current_row.monitored=batch."knownMonitor" AND current_row."hasFile"=batch."knownFile"
			AND current_row."infoHash" IS NOT DISTINCT FROM batch."knownHash"
			AND current_row."infoHashSource" IS NOT DISTINCT FROM batch."knownSource"
			AND (current_row.data=batch."knownData" OR
				(batch."knownData" IS NULL AND current_row."updatedAt"=batch."formerUpdate"))`);
	if (count !== rows.length) throw new Error("Library changed during collection");
}

/** The status fence and notification handoff are part of this same transaction. */
export async function publishLibrary(
	tx: Prisma.TransactionClient,
	stage: LibraryStage,
	instanceId: string,
	cachedAt: Date,
	provider?: Provider,
) {
	let itemsAdded = 0,
		itemsUpdated = 0,
		itemsRemoved = 0;
	let binary: boolean | undefined;
	for (const batch of stage.batches()) {
		if (provider && batch.length > 1) {
			const updates = batch.filter((row) => row.former);
			const creates = batch
				.filter((row) => !row.former)
				.map(({ former: _prior, clearCorrelation: _reset, triggerLabels: _labels, ...item }) => ({
					...item,
					instanceId,
					cachedAt,
				}));
			if (updates.length) {
				binary ??= provider === "sqlite" && (await binaryProjection(tx));
				await updateBatch(tx, updates, provider, instanceId, cachedAt, binary);
			}
			if (creates.length) await tx.libraryCache.createMany({ data: creates });
			itemsAdded += creates.length;
			itemsUpdated += updates.length;
			continue;
		}
		for (const {
			former,
			clearCorrelation,
			triggerLabels: _triggerLabels,
			arrItemId,
			itemType,
			...fields
		} of batch) {
			if (former) {
				await tx.libraryCache.update({
					where: { ...former, instanceId, arrItemId, itemType },
					data: {
						...fields,
						cachedAt,
						updatedAt: new Date(),
						...(clearCorrelation
							? {
									infoHash: null,
									infoHashSource: null,
									pathBackfillRetryAfter: null,
									torrentState: null,
									torrentRatio: null,
									torrentSyncedAt: null,
								}
							: {}),
					},
				});
				itemsUpdated++;
			} else {
				await tx.libraryCache.create({
					data: {
						instance: { connect: { id: instanceId } },
						arrItemId,
						itemType,
						...fields,
						cachedAt,
					},
				});
				itemsAdded++;
			}
		}
	}
	for (const rows of stage.removals()) {
		const result = await tx.libraryCache.deleteMany({ where: { instanceId, OR: rows } });
		if (result.count !== rows.length) throw new Error("Library changed during collection");
		itemsRemoved += rows.length;
	}
	if ((await tx.libraryCache.count({ where: { instanceId } })) !== stage.size)
		throw new Error("Library membership changed during collection");
	return { itemsAdded, itemsUpdated, itemsRemoved };
}
