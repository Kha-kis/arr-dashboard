"""Independent readback of a clean, stopped test copy in a private directory."""

from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
from tempfile import TemporaryDirectory


def ms(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    assert parsed.tzinfo is not None
    return round(parsed.timestamp() * 1000)


def digest(value):
    return sha256(json.dumps(value, separators=(",", ":")).encode()).hexdigest()


def verify_stopped(payload, journal, expected):
    assert __debug__ and payload.startswith(b"SQLite format 3\x00")
    assert journal in ("wal", "delete") and expected["finished"] in (3, 7)
    with TemporaryDirectory() as scratch:
        path = Path(scratch) / "stopped.db"
        path.write_bytes(payload)
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA query_only=ON")
            assert db.execute("PRAGMA journal_mode").fetchall() == [(journal,)]
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            verify_history(db, expected)
            owner = verify_providers(db, expected)
            verify_inventory(db, expected, owner)
        finally:
            db.close()
        assert path.read_bytes() == payload
    return sha256(payload).hexdigest()


def verify_history(db, expected):
    rows = db.execute("""
        SELECT id,instanceId,startedAt,completedAt,status,isDryRun,itemsCleaned,itemsSkipped,itemsWarned
        FROM queue_cleaner_logs ORDER BY startedAt,id
    """).fetchall()
    count = min(expected["finished"], 6)
    assert len(rows) == count == expected["history"]
    ids = set()
    stamps = []
    for key, owner, start, end, *fields in rows:
        assert key and key not in ids and owner == rows[0][1]
        assert fields == ["completed", 1, 0, 0, 0]
        assert ms(end) >= ms(start) > (stamps[-1][-1] if stamps else 0)
        ids.add(key)
        stamps.append([key, owner, ms(start), ms(end)])
    assert digest(stamps) == expected["activity"]
    # The initial entries survive new publications with the same IDs and timestamps.
    assert digest(stamps[:3]) == expected["firstActivity"]
    assert db.execute("""
        SELECT instanceId, enabled, dryRunMode, lastRunAt, lastRunItemsCleaned, lastRunItemsSkipped
        FROM queue_cleaner_configs
    """).fetchall() == [(rows[0][1], 0, 1, rows[-1][3], 0, 0)]


def verify_providers(db, expected):
    services = db.execute("""
        SELECT s.id,s.service,s.baseUrl,s.enabled,u.username
        FROM ServiceInstance s LEFT JOIN User u ON u.id=s.userId ORDER BY s.service
    """).fetchall()
    assert len(services) == 2
    plex, sonarr = (r[0] for r in services)
    assert plex and sonarr and plex != sonarr
    assert digest([plex, sonarr]) == expected["providers"]
    assert services == [
        (plex, "PLEX", "http://127.0.0.1:39167", 1, "capacity-owner"),
        (sonarr, "SONARR", "http://127.0.0.1:39168", 1, "capacity-owner"),
    ]
    assert db.execute("SELECT instanceId FROM queue_cleaner_configs").fetchall() == [(sonarr,)]
    owner = (plex, 0, 1)
    assert db.execute("""
        SELECT id,connectionGeneration,identityGeneration,identityStatus,identityKind,expectedIdentity
        FROM ServiceInstance WHERE service='PLEX'
    """).fetchall() == [(*owner, "verified", "plex-machine-identifier", "capacity-local-plex")]
    assert (
        db.execute("""
        SELECT instanceId,connectionGeneration,identityGeneration,workKey
        FROM provider_native_inventory_runs
    """).fetchall()
        == [(*owner, "paired")] * expected["finished"]
    )
    return owner


def verify_receipts(owner, passes, heads):
    # Two missing comparisons can agree, but cannot authorize a publication.
    assert len(passes) == 2 and passes[0] == passes[1]
    assert all(isinstance(d, str) and re.fullmatch("[0-9a-f]{64}", d) for d in passes[0])
    assert len(heads) == 2
    stamp = heads[0][6]
    assert isinstance(stamp, str) and ms(stamp) > 0
    assert heads == [(*owner, *passes[0], 1, stamp, stamp, None, None)] * 2


def verify_inventory(db, expected, owner):
    db.row_factory = sqlite3.Row
    runs = [
        dict(row)
        for row in db.execute("""
        SELECT id, state, activeSlotKey, leaseUntil, claimToken, lastFailureCategory,
               createdAt, updatedAt, nextAttemptAt
        FROM provider_native_inventory_runs ORDER BY createdAt,id
    """)
    ]
    deadlines = [5, 10, 20, 40, 60, 60]
    assert len(runs) == expected["finished"]
    next_start = 0
    for i, row in enumerate(runs):
        assert all(row[k] is None for k in ("activeSlotKey", "leaseUntil", "claimToken"))
        assert ms(row["updatedAt"]) >= ms(row["createdAt"]) >= next_start
        if i < 6:
            assert row["state"] == "incomplete" and row["lastFailureCategory"] == "coverage-incomplete"
            next_start = ms(row["nextAttemptAt"])
            assert next_start - ms(row["updatedAt"]) == 60000 * deadlines[i]
        else:
            assert row["state"] == "published"
    heads = [
        dict(row)
        for row in db.execute("""
        SELECT domain, generationId, publishedPassId, itemCount, lastAttemptResult, contentDigest, scopeDigest, observedAt
        FROM provider_native_inventory_snapshots ORDER BY domain
    """)
    ]
    assert digest([runs, heads]) == expected["inventory"]
    live = len(runs) == 7
    assert db.execute("SELECT COUNT(*) FROM provider_native_inventory_stage_items").fetchone()[0] == (
        24000 if live else 0
    )
    assert db.execute("SELECT COUNT(*) FROM provider_native_inventory_seen_items").fetchone()[0] == (
        24000 if live else 0
    )
    assert db.execute("SELECT COUNT(*) FROM provider_native_inventory_page_receipts").fetchone()[0] == (
        48 if live else 0
    )
    assert db.execute("SELECT COUNT(*) FROM provider_native_inventory_passes").fetchone()[0] == (
        2 if live else 0
    )
    assert db.execute("SELECT COUNT(*) FROM provider_native_inventory_items").fetchone()[0] == (
        0 if live else 0
    )
    if not live:
        assert not heads
        return
    passes = list(
        db.execute("""
        SELECT id, ordinal, state, runId, libraryItemCount, episodeItemCount, comparisonDigest, scopeDigest
        FROM provider_native_inventory_passes ORDER BY ordinal
    """)
    )
    ownership = db.execute("""
        SELECT instanceId,connectionGeneration,identityGeneration,contentDigest,scopeDigest,
               scopeCount,observedAt,lastAttemptAt,lastAttemptToken,lastAttemptReason
        FROM provider_native_inventory_snapshots ORDER BY domain
    """)
    verify_receipts(owner, [row[6:] for row in passes], [tuple(row) for row in ownership])
    assert heads[0]["generationId"] and heads[0]["generationId"] == heads[1]["generationId"]
    assert all(
        h["publishedPassId"] == passes[1][0] and h["lastAttemptResult"] == "success" for h in heads
    )
    assert [(h["domain"], h["itemCount"]) for h in heads] == [("episode", 11500), ("library", 500)]
    for ordinal, row in enumerate(passes, 1):
        assert row[1:6] == (ordinal, "complete", runs[-1]["id"], 500, 11500)
        for domain, count, offset in (("library", 500, 1), ("episode", 11500, 10001)):
            params = (row[0], domain)
            received = list(
                db.execute(
                    """
                SELECT startIndex, rawCount, rowCount, isLast FROM provider_native_inventory_page_receipts
                WHERE passId=? AND domain=? ORDER BY startIndex
            """,
                    params,
                )
            )
            assert [tuple(r) for r in received] == [
                (k, 500, 500, int(k + 500 == count)) for k in range(0, count, 500)
            ]
            check_payload(db, params, offset, count)
            for actual in (
                db.execute(
                    """SELECT nativeId FROM provider_native_inventory_stage_items WHERE passId=? AND domain=? ORDER BY CAST(nativeId AS INTEGER)""",
                    params,
                ),
                db.execute(
                    """SELECT nativeId FROM provider_native_inventory_seen_items WHERE passId=? AND domain=? ORDER BY CAST(nativeId AS INTEGER)""",
                    params,
                ),
            ):
                assert [r[0] for r in actual] == [str(offset + k) for k in range(count)]


def check_payload(db, params, offset, count):
    # Compare stored payloads, not just ID membership, after each clean stop.
    rows = db.execute(
        """SELECT nativeId, title, parentNativeId FROM provider_native_inventory_stage_items
        WHERE passId=? AND domain=? ORDER BY CAST(nativeId AS INTEGER)""",
        params,
    )
    episode = params[1] == "episode"
    prefix = "Episode " if episode else "Show "
    seen = 0
    for i, row in enumerate(rows):
        assert tuple(row) == (str(offset + i), prefix + str(i), str(1 + i // 23) if episode else None)
        seen += 1
    assert seen == count
