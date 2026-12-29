"""Offline acceptance and refusal tests. These never call the Docker CLI."""

from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compare as host  # noqa: E402
from cold import check_payload, digest, ms, verify_history  # noqa: E402

IMAGE = "sha256:" + "a" * 64
VOLUME = "b" * 64
C_ID = "c" * 64
REVISION = "d" * 40
LABEL = "e" * 48
OPTS = "--max-old-space-size=768"
GOOD_ENV = dict(
    GITHUB_ACTIONS="true",
    RUNNER_KIND="github-hosted",
    GITHUB_REPOSITORY="Kha-kis/arr-dashboard",
    GITHUB_EVENT_NAME="pull_request",
    GITHUB_HEAD_REF="codex/cache-packaged-comparison",
    GITHUB_RUN_ATTEMPT="1",
    EXPECTED_ARCH="amd64",
    TEST_JOURNAL="wal",
    TEST_REVISION=REVISION,
)
INFO = {
    "Id": C_ID,
    "Image": IMAGE,
    "Config": {"Labels": {host.MARK: LABEL}},
    "HostConfig": {
        "NetworkMode": "none",
        "Privileged": False,
        "PortBindings": {},
        "Memory": host.LIMIT,
        "MemorySwap": host.LIMIT,
        "RestartPolicy": {"Name": "no"},
        "Binds": [],
    },
    "Mounts": [{"Type": "volume", "Name": VOLUME, "Destination": "/config", "RW": True}],
    "RestartCount": 0,
    "State": {"Status": "created", "Running": False},
}


def sensor(t, pid=101):
    return "CAPACITY_V1 " + json.dumps(dict(t=t, pid=pid, heap=512, rss=2048, maxRssKiB=4))


def logs():
    return "\n".join(
        [
            sensor(2),
            "ignored line",
            "{invalid",
            json.dumps(
                dict(
                    category="native-inventory-work",
                    time="2026-12-01T00:00:00.000Z",
                    completed=1,
                    superseded=0,
                    incomplete=3,
                    retryable=4,
                )
            ),
            '{"category":"native-inventory-retention","deletedRows":72075}',
            sensor(2002),
        ]
    )


class Controls(unittest.TestCase):
    def test_runner_and_built_image(self):
        def observe(*args):
            self.assertEqual(args[0], "context")
            return "default" if args[1] == "show" else "unix:///var/run/docker.sock"

        img = dict(
            Architecture="amd64",
            Os="linux",
            Id=IMAGE,
            Config={
                "Labels": {"org.opencontainers.image.revision": REVISION},
                "Env": ["NODE_OPTIONS=" + OPTS],
            },
        )
        with (
            patch.object(host, "docker", side_effect=observe),
            patch.object(host, "inspect", return_value=img),
            patch.object(host.platform, "machine", return_value="x86_64"),
            patch.object(host.sys, "platform", "linux"),
            patch.dict(host.os.environ, GOOD_ENV, clear=True),
        ):
            self.assertEqual(host.identity(), ("wal", IMAGE, OPTS, "amd64", REVISION))
            with patch.dict(host.os.environ, {"TEST_JOURNAL": "delete"}):
                self.assertEqual(host.identity()[0], "delete")
            for key in [*GOOD_ENV, "DOCKER_CONTEXT", "DOCKER_HOST"]:
                with self.subTest(key=key), patch.dict(host.os.environ, {key: "wrong"}):
                    with self.assertRaises(AssertionError):
                        host.identity()
            for key in ["Architecture", "Os", "Id"]:
                with self.subTest(key=key), patch.dict(img, {key: "wrong"}):
                    with self.assertRaises(AssertionError):
                        host.identity()
            with patch.dict(
                img["Config"]["Labels"], {"org.opencontainers.image.revision": "0" * 40}
            ):
                with self.assertRaises(AssertionError):
                    host.identity()

    def test_stopped_service_and_publication_ownership(self):
        import cold

        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("""
                CREATE TABLE User(id, username);
                INSERT INTO User VALUES (1,'capacity-owner'),(2,'other');
                CREATE TABLE ServiceInstance(id,userId,service,enabled,baseUrl,identityStatus,
                                             identityKind,expectedIdentity,connectionGeneration,identityGeneration);
                INSERT INTO ServiceInstance VALUES
                    ('p',1,'PLEX',1,'http://127.0.0.1:39167','verified','plex-machine-identifier','capacity-local-plex',0,1),
                    ('s',1,'SONARR',1,'http://127.0.0.1:39168','unverified',NULL,NULL,0,0);
                CREATE TABLE queue_cleaner_configs(instanceId);
                INSERT INTO queue_cleaner_configs VALUES ('s');
                CREATE TABLE provider_native_inventory_runs(instanceId,connectionGeneration,identityGeneration,workKey);
                INSERT INTO provider_native_inventory_runs VALUES ('p',0,1,'paired');
            """)
            expected = {"providers": digest(["p", "s"]), "finished": 1}
            self.assertEqual(cold.verify_providers(db, expected), ("p", 0, 1))
            with self.assertRaises(AssertionError):
                cold.verify_providers(db, {**expected, "providers": digest(["old", "s"])})
            for i, change in enumerate(
                (
                    lambda: db.execute("UPDATE ServiceInstance SET userId=2 WHERE service='PLEX'"),
                    lambda: db.execute(
                        "UPDATE ServiceInstance SET expectedIdentity='other' WHERE service='PLEX'"
                    ),
                    lambda: db.execute("UPDATE ServiceInstance SET identityStatus='unverified'"),
                    lambda: db.execute("UPDATE ServiceInstance SET identityGeneration=2"),
                    lambda: db.execute("UPDATE ServiceInstance SET enabled=0"),
                    lambda: db.execute("UPDATE queue_cleaner_configs SET instanceId='p'"),
                    lambda: db.execute(
                        "UPDATE provider_native_inventory_runs SET workKey='library'"
                    ),
                    lambda: db.execute("UPDATE provider_native_inventory_runs SET instanceId='s'"),
                    lambda: db.execute(
                        "UPDATE provider_native_inventory_runs SET connectionGeneration=1"
                    ),
                )
            ):
                with self.subTest(case=i), self.assertRaises(AssertionError):
                    change()
                    cold.verify_providers(db, expected)
                db.rollback()

        content, scope = "a" * 64, "b" * 64
        observed = "2026-08-02T00:26:17.839Z"
        row = ("p", 0, 1, content, scope, 1, observed, observed, None, None)
        passes = [(content, scope)] * 2
        owner = ("p", 0, 1)
        cold.verify_receipts(owner, passes, [row, row])
        for bad in [None, "", "malformed", "0" * 63, "X" * 64]:
            for invalid in [(bad, scope), (content, bad)]:
                forged = (*owner, *invalid, *row[5:])
                with self.assertRaises(AssertionError):
                    cold.verify_receipts(owner, [invalid, invalid], [forged, forged])
        with self.assertRaises(AssertionError):
            cold.verify_receipts(owner, [passes[0], (scope, content)], [row, row])
        for i, bad in enumerate(
            ("s", 1, 2, scope, content, 2, None, None, "pending", "unexpected")
        ):
            changed = (*row[:i], bad, *row[i + 1 :])
            with self.subTest(field=i), self.assertRaises(AssertionError):
                cold.verify_receipts(owner, passes, [row, changed])

    def test_cold_payloads(self):
        db = sqlite3.connect(":memory:")
        try:
            db.execute(
                "CREATE TABLE provider_native_inventory_stage_items (passId,domain,nativeId,title,parentNativeId)"
            )
            db.executemany(
                "INSERT INTO provider_native_inventory_stage_items VALUES (1,?,?,?,?)",
                [("library", "1", "Show 0", None), ("episode", "10001", "Episode 0", "1")],
            )
            check_payload(db, (1, "library"), 1, 1)
            check_payload(db, (1, "episode"), 10001, 1)
            for change in (
                lambda: db.execute(
                    "UPDATE provider_native_inventory_stage_items SET parentNativeId='stale' WHERE nativeId='10001'"
                ),
                lambda: db.execute(
                    "UPDATE provider_native_inventory_stage_items SET title='stale' WHERE nativeId='10001'"
                ),
            ):
                db.execute("SAVEPOINT unchanged")
                change()
                with self.assertRaises(AssertionError):
                    check_payload(db, (1, "episode"), 10001, 1)
                db.execute("ROLLBACK TO unchanged")
        finally:
            db.close()

    def test_ownership_and_isolation(self):
        def check(info):
            return host.validate_container(info, C_ID, LABEL, VOLUME, IMAGE)

        self.assertEqual(check(INFO)["Status"], "created")
        for key, change in [
            ("Id", "other"),
            ("Image", "other"),
            ("RestartCount", 1),
            ("Mounts", []),
            ("Mounts", INFO["Mounts"] * 2),
        ]:
            with self.subTest(key=key), self.assertRaises((AssertionError, ValueError)):
                check({**INFO, key: change})
        for key, change in [
            ("Memory", 0),
            ("MemorySwap", -1),
            ("Privileged", True),
            ("NetworkMode", "bridge"),
            ("PortBindings", {"80/tcp": [{}]}),
            ("RestartPolicy", {"Name": "always"}),
            ("Binds", ["/tmp:/config"]),
        ]:
            info = deepcopy(INFO)
            info["HostConfig"][key] = change
            with self.subTest(key=key), self.assertRaises(AssertionError):
                check(info)
        for key, change in [
            ("Type", "bind"),
            ("Name", "other"),
            ("Destination", "/tmp"),
            ("RW", False),
        ]:
            info = deepcopy(INFO)
            info["Mounts"][0][key] = change
            with self.subTest(key=key), self.assertRaises(AssertionError):
                check(info)
        with self.assertRaises(AssertionError):
            check({**INFO, "Config": {"Labels": {host.MARK: "other"}}})

    def test_samples_and_failed_ticks(self):
        measured = host.summarize(logs())
        self.assertEqual(
            (measured["ticks"], measured["reclaimed"], measured["samples"]), (1, 72075, 2)
        )
        self.assertEqual(measured["firstTick"], 1796083200000)
        self.assertFalse(measured["failures"] or measured["unhandled"])
        for suffix in [sensor(2002), sensor(32002), sensor(3002, pid=102)]:
            with self.assertRaises(AssertionError):
                host.summarize(logs() + "\n" + suffix)
        with self.assertRaises(AssertionError):
            host.summarize("{}")
        for category in ["work", "admission", "retention", "retention-tick", "scheduler-tick"]:
            event = {"category": "native-inventory-" + category + "-failed"}
            self.assertTrue(host.summarize(logs() + "\n" + json.dumps(event))["failures"])
        self.assertEqual(
            measured["dispositions"], dict(completed=1, superseded=0, incomplete=3, retryable=4)
        )
        for label in ["native-inventory-slice-overdue", "unexpected-execution-error"]:
            self.assertEqual(
                host.summarize(logs() + "\n" + json.dumps({"category": label}))["failures"],
                {label: 1},
            )
        metrics = host.summarize(
            logs()
            + "\nP2028 SQLITE_BUSY hidden-message\nRestoreRuntimeAdmissionError\nrun-result-commit P1008"
        )
        self.assertNotIn("hidden-message", json.dumps(metrics))
        self.assertEqual(metrics["pressureLines"], dict(busy=2, admission=1, runResult=1))
        for msg in ["Unhandled rejection", "Uncaught exception", "ERR_UNHANDLED_REJECTION"]:
            self.assertTrue(host.summarize(logs() + "\n" + msg)["unhandled"])

    def test_exact_first_history_survives_second_lifetime(self):
        db = sqlite3.connect(":memory:")
        try:
            db.execute(
                "CREATE TABLE queue_cleaner_configs (instanceId,enabled,dryRunMode,lastRunAt,lastRunItemsCleaned,lastRunItemsSkipped)"
            )
            db.execute(
                "CREATE TABLE queue_cleaner_logs (id,instanceId, startedAt, completedAt, status, isDryRun,itemsCleaned,itemsSkipped,itemsWarned)"
            )
            rows = [
                [
                    str(i),
                    "one",
                    f"2026-12-21T00:00:{i * 2:02}Z",
                    f"2026-12-21T00:00:{i * 2 + 1:02}Z",
                ]
                for i in range(6)
            ]
            db.executemany(
                "INSERT INTO queue_cleaner_logs VALUES (?,?,?,?,'completed',1,0,0,0)", rows
            )
            db.execute(
                "INSERT INTO queue_cleaner_configs VALUES ('one',0,1,?,0,0)", (rows[-1][-1],)
            )
            stamps = [[key, owner, ms(start), ms(end)] for key, owner, start, end in rows]
            expected = dict(
                finished=7, history=6, activity=digest(stamps), firstActivity=digest(stamps[:3])
            )
            verify_history(db, expected)
            # The new live digest agrees with a replaced row, the prior one does not.
            db.execute("UPDATE queue_cleaner_logs SET id='late' WHERE id='1'")
            stamps[1][0] = "late"
            expected["activity"] = digest(stamps)
            with self.assertRaises(AssertionError):
                verify_history(db, expected)
        finally:
            db.close()

    def test_single_host_window_order_and_refusals(self):
        from paired import BASE, paired

        baseline = "sha256:" + "f" * 64
        specs = ("wal", IMAGE, OPTS, "amd64", REVISION)

        def exercise(spec=specs, old=baseline, opts=OPTS, fail=False):
            with (
                patch.object(host, "identity", return_value=spec),
                patch.object(host, "built_image", return_value=(old, opts)) as lookup,
                patch.object(host, "emit") as emit,
                patch.object(host, "run") as run,
            ):
                if fail:
                    run.side_effect = [None, TimeoutError("unknown")]
                    with self.assertRaises(TimeoutError):
                        paired()
                    self.assertEqual(run.call_count, 2)
                    self.assertFalse(any("completedPair" in x.kwargs for x in emit.call_args_list))
                    return
                paired()
                lookup.assert_called_once_with("arr-dashboard:reference", BASE, "amd64")
                self.assertEqual(
                    [x.args[1] for x in run.call_args_list], [IMAGE, baseline, baseline, IMAGE]
                )
                self.assertEqual(
                    [x.args[4] for x in run.call_args_list], [REVISION, BASE, BASE, REVISION]
                )
                self.assertTrue(
                    all(
                        x.kwargs == {"paired": True, "simultaneous": True}
                        for x in run.call_args_list
                    )
                )
                self.assertTrue(emit.call_args.kwargs["completedPair"])

        exercise()
        exercise(fail=True)
        with self.assertRaises(AssertionError):
            exercise(old=IMAGE)
        with self.assertRaises(AssertionError):
            exercise(opts=OPTS + " --different")
        for idx, value in ((0, "delete"), (3, "arm64"), (4, BASE)):
            other = list(specs)
            other[idx] = value
            with self.assertRaises(AssertionError):
                exercise(other)

    def test_numeric_phase_windows(self):
        rows = [
            [n, 20 + n, 3, 15, 23, 32, 8, -1, 0, 6, 2, 0, 0, 6, 4, 4, 1, 0, 0, 1, 1, 0, 1]
            for n in range(240)
        ]
        rows[1][7:9] = [8, 2]
        rows[1][11:13] = [1, 1]
        rows[2][17] = rows[2][21] = 1

        def text(records):
            return "\n".join("CAPACITY_PHASE " + json.dumps(row) for row in records)

        self.assertEqual(host.phase_rows("unrelated\n" + text(reversed(rows)), 19, 260), rows)
        for bad in (
            text(rows[1:]),
            text([*rows, rows[0]]),
            text([rows[0] + [7], *rows[1:]]),
            "CAPACITY_PHASE private",
            "CAPACITY_PHASE " + json.dumps({"raw": "private"}),
        ):
            with self.assertRaises(AssertionError) as caught:
                host.phase_rows(bad, 19, 260)
            self.assertNotIn("private", str(caught.exception))
        for i, value in (
            (0, -1),
            (0, 240),
            (1, 19),
            (1, 260),
            (2, -1),
            (2, True),
            (3, 2),
            (4, 14),
            (5, 22),
            (6, 33),
            (7, 3),
            (7, -2),
            (8, 1),
            (9, 1),
            (10, 0),
            (10, 7),
            (11, 7),
            (12, 1),
            (14, 7),
            (15, None),
            (16, 0),
            (16, 5),
            (20, "private"),
            (21, 1),
            (22, 6),
        ):
            broken = rows[0].copy()
            broken[i] = value
            with self.assertRaises(AssertionError):
                host.phase_rows(text([broken, *rows[1:]]), 19, 260)

        empty = [*rows[0][:9], *([0] * 14)]
        with self.assertRaises(AssertionError):
            host.phase_rows(text([empty, *rows[1:]]), 19, 260)

    def test_distinguish_server_arrival_from_client_overlap(self):
        event = dict(
            event="trial",
            elapsed=410,
            edges=[1000, 1275, 1276],
            slot=0,
            writer=True,
            periodUs=275000,
            primary=[0, 340000, 345000],
            companion=[5, 350000, 351000],
        )
        self.assertTrue(host.verify_pair(event, 0))

        def row(n, stamp, lag=0):
            return [n, stamp, 4000, 10000, 15000, 20000, *([0] * 16), lag]

        on_time = [row(0, 1004), row(1, 1003)]
        late = [row(0, 1300), row(1, 1302)]
        self.assertEqual(host.exposure(event, on_time), [[1, 1, 1], [1, 1, 1]])
        self.assertEqual(host.exposure(event, late), [[0, 0, 0], [0, 0, 0]])
        # Process paused before taking its wall sample. The handler could have
        # started before release even though sample + elapsed suggests later.
        paused = row(0, 1274, 10000)
        paused[2] = 10000
        self.assertEqual(host.exposure(event, [paused, late[1]]), [[-1, -1, 0], [0, 0, 0]])
        self.assertEqual(
            host.exposure(event, [row(0, 1265), row(1, 1277)]), [[1, -1, 0], [-1, 0, 0]]
        )
        for bad in (late[::-1], [row(0, 990), late[1]], [row(0, 1400), late[1]]):
            with self.assertRaises(AssertionError):
                host.exposure(event, bad)

    def test_only_fixed_numeric_foreground_samples_match_each_profile(self):
        row = dict(
            event="request",
            elapsed=14,
            profile="stress",
            startMs=2,
            headUs=7403,
            totalUs=8100,
            rows=2,
            pages=4,
        )
        stream = {k: [] for k in ("idle", "normal", "stress", "locked")}
        for key in stream:
            host.sample_request(stream, {**row, "profile": key})
        expected = [[key, 1, 8.1] for key in stream]
        host.finish_requests(stream, expected)
        for change in (
            dict(extra="secret"),
            dict(profile="cold"),
            dict(elapsed=True),
            dict(startMs=18),
            dict(rows=8),
            dict(headUs=8101),
            dict(totalUs=-1),
            dict(pages="secret"),
        ):
            with self.assertRaises(AssertionError):
                host.sample_request(stream, {**row, **change})
        for altered in (
            expected[:-1],
            expected[:3] + expected[:1],
            expected[:3] + [["locked", 1, 8.2]],
            expected[:3] + [["locked", 0, 8.1]],
        ):
            with self.assertRaises(AssertionError):
                host.finish_requests(stream, altered)

    def test_workload_stdout_agrees_with_terminal_outcome(self):
        row = dict(first=5, last=7, runs=2, failures=0, disabled=False)
        record = dict(
            event="jobs",
            elapsed=10,
            priorRequestMs=None,
            requestMs=8,
            observedMs=9,
            terminal=True,
            inventory=row,
            retention=row,
        )
        result = dict(
            event="result",
            phase="first",
            journal="wal",
            arch="amd64",
            elapsed=12,
            jobs={"native-inventory": row, "native-inventory-retention": row},
        )
        names = ("idle", "normal", "stress", "locked")
        observations = [
            dict(
                event="request",
                elapsed=9,
                startMs=2,
                rows=1,
                pages=2,
                profile=name,
                headUs=1863,
                totalUs=2020,
            )
            for name in names
        ]
        diagnostic = {**result, "requests": [[name, 1, 2.02] for name in names]}

        def collect(rows, paired=False, simultaneous=False):
            with patch.object(host, "emit"), patch.object(host.subprocess, "Popen") as popen:
                proc = popen.return_value.__enter__.return_value
                proc.stdout = [json.dumps(r) for r in rows]
                proc.wait.return_value = 0
                data = dict(
                    key="not-for-stdout",
                    password="test-only",
                    paired=paired,
                    simultaneous=simultaneous,
                )
                value = host.exercise(C_ID, "wal", "first", "amd64", data)
                proc.wait.assert_called_once_with(timeout=15)
                return value

        timing = dict(
            event="timing", elapsed=10, snapshot=9, rows=[[2, 0, 7, 8, None, 1, False, False]] * 3
        )
        offsets = (None, -13, 13, 0, -13, 0, None, 13, 0, 13, -13, None, 13, None, 0, -13)
        steps = [
            dict(
                event="trial",
                elapsed=8,
                heldUs=275000,
                slot=n,
                offset=d,
                primary=[0, 20, 25],
                companion=None if d is None else [10, 20, 25],
            )
            for n, d in enumerate(offsets * 6)
        ]
        cut = dict(event="window", elapsed=10, cutMs=10)
        post = {**timing, "event": "post", "snapshot": 12, "elapsed": 12}
        pre = [*observations, record, timing]
        for step in steps:
            step["elapsed"] = 11
        self.assertEqual(collect([record, timing, result]), result)
        self.assertEqual(
            collect([*pre, cut, *steps, post, diagnostic], True), {**diagnostic, "window": cut}
        )
        # Responses can cross rollback. A late companion is retained, never filtered.
        post = {**post, "snapshot": 400000}
        dual = [
            dict(
                event="trial",
                elapsed=11,
                slot=n,
                writer=n % 4 in (0, 3),
                primary=[0, 20, 25],
                companion=[5, 10, 11],
                periodUs=275000,
                edges=[3000 * n + 1000, 3000 * n + 1275, 3000 * n + 1276],
            )
            for n in range(120)
        ]
        self.assertEqual(
            collect([*pre, cut, *dual, post, diagnostic], True, True),
            {**diagnostic, "window": cut, "postMs": post["snapshot"], "pairs": dual},
        )
        for bad in (steps, dual[:-1], [*dual, dual[-1]], dual[::-1]):
            with self.assertRaises(AssertionError):
                collect([*pre, cut, *bad, post, diagnostic], True, True)
        for patch_ in (
            {"primary": [0, 1, 0]},
            {"companion": None},
            {"writer": 1},
            {"writer": False},
            {"slot": 1},
            {"periodUs": 0},
            {"periodUs": 5},
            {"edges": [1000, 1000, 1275]},
            {"edges": [1000, 1275, 1274]},
            {"edges": [True, 276, 277]},
            {"edges": dual[1]["edges"]},
            {"companion": [25, 5, 6]},
            {"extra": "private"},
        ):
            with self.assertRaises(AssertionError):
                collect([*pre, cut, {**dual[0], **patch_}, *dual[1:], post, diagnostic], True, True)
        cross = {**steps[0], "primary": [17, 275000, 310000]}
        late = {**steps[1], "companion": [300000, 10, 20]}
        self.assertTrue(host.verify_trial(cross, 0))
        self.assertTrue(host.verify_trial(late, 1))
        self.assertFalse(host.verify_trial({**steps[0], "primary": [275000, 1, 3]}, 0))
        self.assertEqual(
            collect([*pre, cut, cross, late, *steps[2:], post, diagnostic], True),
            {**diagnostic, "window": cut},
        )
        # Preserve safe stage/status on a failed request after the cutoff.
        for status, bad in ((503, 0), (503, 1), (0, 0)):
            outcomes = [[0, 200, True, 10, 20, 30], [1, 200, True, 20, 30, 40]]
            outcomes[bad] = [bad, status, False, 15, 20 if status else -1, 35]
            pair_error = dict(
                event="pair-failure",
                slot=0,
                writer=True,
                elapsed=20,
                released=True,
                outcomes=outcomes,
            )
            with (
                patch.object(host, "emit") as feedback,
                patch.object(host.subprocess, "Popen") as run,
            ):
                proc = run.return_value.__enter__.return_value
                proc.stdout = list(
                    map(
                        json.dumps, [*pre, cut, pair_error, dict(event="failure", stage="cooldown")]
                    )
                )
                with self.assertRaisesRegex(AssertionError, "driver failed"):
                    host.exercise(
                        C_ID,
                        "wal",
                        "first",
                        "amd64",
                        dict(key="secret", password="secret", paired=True, simultaneous=True),
                    )
                self.assertEqual(
                    feedback.call_args_list[-2].kwargs, dict(step="first", unusablePair=pair_error)
                )
            for invalid in (
                {"slot": 1},
                {"raw": "private"},
                {"released": 1},
                {"outcomes": outcomes[:1]},
                {"outcomes": outcomes[::-1]},
                {"outcomes": [[0, 0, True, 5, 1, 3], outcomes[1]]},
            ):
                with self.assertRaises(AssertionError):
                    host.verify_pair_failure({**pair_error, **invalid}, 0)
        with (
            patch.object(host, "emit") as feedback,
            patch.object(host.subprocess, "Popen") as popen,
        ):
            error = dict(event="http-failure", status=429, operation="not-public")
            failure = dict(
                event="failure",
                stage="cooldown",
                lines=[".mjs:100:21", "not-public"],
                code="not-public",
            )
            proc = popen.return_value.__enter__.return_value
            proc.stdout = list(map(json.dumps, [*pre, cut, error, failure]))
            proc.wait.return_value = 1
            with self.assertRaisesRegex(AssertionError, "driver failed"):
                host.exercise(
                    C_ID,
                    "wal",
                    "first",
                    "amd64",
                    dict(key="secret", password="secret", paired=True),
                )
            self.assertEqual(
                feedback.call_args_list[-2].kwargs,
                dict(step="first", httpFailure=429, cooldown=True),
            )
            self.assertEqual(
                feedback.call_args.kwargs,
                dict(step="first", failure="cooldown", lines=[".mjs:100:21"]),
            )
            self.assertNotIn("not-public", str(feedback.call_args_list))
            popen.assert_called_once()
        for bad in (
            {**timing, "extra": "private"},
            {**timing, "rows": timing["rows"][:2]},
            {**timing, "snapshot": True},
            {**timing, "rows": [[2, 0, 1, 4, None, 3, False, False]] * 3},
            {**timing, "rows": [[2, 0, 7, 8, None, 1, 1, "private"]] * 3},
        ):
            with self.assertRaises(AssertionError):
                collect([record, bad, result])
        for patch_ in (
            dict(extra="private"),
            dict(heldUs=False),
            dict(slot=1),
            dict(primary=[0, 3, 2]),
            dict(offset=0),
            dict(companion=[1, 2, 3]),
        ):
            with self.assertRaises(AssertionError):
                host.verify_trial({**steps[0], **patch_}, 0)
        with self.assertRaises(AssertionError):
            host.verify_trial({**steps[3], "offset": False}, 3)
        for stream, paired in (
            ([result], False),
            ([record, result], False),
            ([record, timing, result, record], False),
            ([steps[0], record, timing, result], False),
            ([*pre, cut, *steps[:-1], post, diagnostic], True),
            ([*pre, cut, *steps, steps[-1], post, diagnostic], True),
            ([*pre, *steps, post, diagnostic], True),
            ([*pre, cut, *steps, diagnostic], True),
            ([*pre, cut, *steps, post, post, diagnostic], True),
            ([*pre, cut, *steps, post, observations[1], diagnostic], True),
            ([*pre, cut, *steps, {**post, "snapshot": 9}, diagnostic], True),
            (
                [
                    *pre,
                    cut,
                    *steps,
                    {**post, "rows": [[2, 1, 7, 8, 6, 1, False, False]] * 3},
                    diagnostic,
                ],
                True,
            ),
            ([*pre, {**cut, "cutMs": True}, *steps, post, diagnostic], True),
            (
                [*pre, cut, {**steps[0], "primary": [300000, 3, 4]}, *steps[1:], post, diagnostic],
                True,
            ),
            ([*pre, cut, *steps, post, record, timing, diagnostic], True),
            ([{**record, "terminal": False}, timing, result], False),
            ([{**record, "event": "failure"}], False),
            ([*observations, record, timing, diagnostic], False),
            ([*observations[1:], record, timing, cut, *steps, post, diagnostic], True),
        ):
            with self.assertRaises(AssertionError):
                collect(stream, paired)

    def test_original_window_excludes_controlled_observations(self):
        # A large peak and an extra tick after the cut may not enter the active series.
        cut = {"cutMs": 1796083200021}

        def req(key, time):
            return "\n".join(
                map(
                    json.dumps,
                    [
                        dict(
                            msg="incoming request",
                            reqId=key,
                            time=time,
                            req=dict(method="GET", url="/api/queue-cleaner/logs?pageSize=25"),
                        ),
                        dict(msg="request completed", reqId=key, responseTime=42),
                    ],
                )
            )

        active = logs() + "\n" + req("00112233", "2026-12-01T00:00:00.018Z")
        extra = [
            sensor(4002).replace("512", "8192"),
            json.dumps(
                dict(
                    category="native-inventory-work",
                    time="2026-12-01T00:00:00.024Z",
                    completed=1,
                    superseded=0,
                    incomplete=0,
                    retryable=0,
                )
            ),
            req("11223344", "2026-12-01T00:00:00.029Z"),
        ]
        full = "\n".join([active, *extra])
        with (
            patch.object(host, "log_text", return_value=active) as read,
            patch.object(host, "emit") as out,
        ):
            result = host.split_window(C_ID, "wal", "first", full, cut)
            self.assertEqual(result, host.summarize(active))
            read.assert_called_once_with(C_ID, "--until", "1796083200.021")
            timings, totals = [call.kwargs for call in out.call_args_list]
            self.assertEqual(timings["httpTimings"], [[1796083200018, 42000]])
            self.assertEqual(timings["trialHttpTimings"], [[1796083200029, 42000]])
            self.assertEqual(totals["wholeStats"]["ticks"], 2)
            self.assertEqual(totals["wholeStats"]["heap"], 8192)
            read.return_value = active.replace("72075", "48050")
            deferred = host.split_window(C_ID, "wal", "first", full, cut)
            self.assertEqual(deferred["reclaimed"], 48050)
            self.assertEqual(out.call_args.kwargs["wholeStats"]["reclaimed"], 72075)
            read.return_value = active
            for bad in (
                full.replace("72075", "48050"),
                full.replace("72075", "96000"),
                active,
                full + "\nUnhandled rejection",
                full + '\n{"category":"native-inventory-admission-failed"}',
            ):
                with self.assertRaises(AssertionError):
                    host.split_window(C_ID, "wal", "first", bad, cut)

    def test_truncated_or_hostile_metrics_do_not_reach_stdout(self):
        for invalid in (
            "CAPACITY_V1 private-value",
            "CAPACITY_V1 "
            + json.dumps(dict(t=3000, pid=101, rss=1, heap=0, maxRssKiB="private-value")),
            sensor(3000).replace("512", '"private-value"'),
            sensor(3000).replace("512", "true"),
            sensor(3000).replace("2048", "-1"),
            '{"category":"native-inventory-retention","deletedRows":"private-value"}',
            '{"category":"native-inventory-work","time":"private-value"}',
        ):
            with self.assertRaises(AssertionError) as problem:
                host.summarize(logs() + "\n" + invalid)
            self.assertNotIn("private-value", str(problem.exception))
            if problem.exception.__context__:
                self.assertTrue(problem.exception.__suppress_context__)

    def test_response_times_keep_only_unique_activity_matches(self):
        a = dict(
            msg="incoming request",
            reqId="e0a00fd1",
            time="2026-12-01T00:00:00.021Z",
            req=dict(method="GET", url="/api/queue-cleaner/logs?pageSize=25", headers="secret"),
        )
        b = dict(msg="request completed", reqId=a["reqId"], responseTime=31.125, user="private")

        def read(*rows):
            return host.http_timings("invalid\n" + "\n".join(map(json.dumps, rows)))

        self.assertEqual(read(a, b), [[1796083200021, 31125]])
        for rows in (
            (a, b, b),
            (a, a, b),
            (a,),
            ({**a, "time": []}, b),
            (a, {**b, "responseTime": True}),
            (a, {**b, "reqId": "aaaaaaaa"}),
            ({**a, "req": {**a["req"], "url": "/private"}}, b),
        ):
            self.assertEqual(read(*rows), [])

    def test_numeric_percentile_uses_each_profile_separately(self):
        series = {"stress": [x * 1000 for x in range(20, 0, -1)], "idle": [3000]}
        host.finish_requests(series, [["stress", 20, 19], ["idle", 1, 3]])
        for wrong in (18, 20, 3, 11):
            with self.assertRaises(AssertionError):
                host.finish_requests(series, [["stress", 20, wrong], ["idle", 1, 3]])

    def test_inventory_events_are_bounded(self):
        row = dict(first=None, last=None, runs=0, failures=0, disabled=False)
        item = dict(
            event="jobs",
            elapsed=200,
            priorRequestMs=None,
            requestMs=195,
            observedMs=198,
            terminal=False,
            inventory=row,
            retention=dict(first=5, last=10, runs=5, failures=1, disabled=True),
        )
        host.verify_jobs(item)
        for change in (
            dict(priorRequestMs=-1),
            dict(requestMs=199),
            dict(priorRequestMs=196),
            dict(terminal=1),
            dict(priorRequestMs=199),
            dict(observedMs=201),
            dict(secret="do-not-print"),
            dict(inventory=None),
            dict(retention={}),
            *(
                dict(inventory={**row, **x})
                for x in (
                    dict(first=False),
                    dict(last=14),
                    dict(first=10, last=1),
                    dict(runs=True),
                    dict(failures=1),
                    dict(disabled=1),
                    dict(secret="do-not-print"),
                )
            ),
        ):
            with self.assertRaises(AssertionError):
                host.verify_jobs({**item, **change})

    def test_inventory_terminal_requires_a_matching_final_observation(self):
        row = dict(first=None, last=None, runs=0, failures=0, disabled=False)
        ready = dict(first=7, last=9, runs=2, failures=0, disabled=False)
        start = dict(
            event="jobs",
            elapsed=2,
            priorRequestMs=None,
            requestMs=0,
            observedMs=1,
            terminal=False,
            inventory=row,
            retention=row,
        )
        final = dict(
            event="jobs",
            elapsed=18,
            priorRequestMs=0,
            requestMs=14,
            observedMs=17,
            terminal=True,
            inventory=ready,
            retention=ready,
        )
        jobs = {"native-inventory": ready, "native-inventory-retention": ready}
        result = dict(event="result", jobs=jobs, elapsed=22)
        hold = host.inventory_event(None, start)
        observed = host.inventory_event(hold, final)
        self.assertIs(host.inventory_event(observed, result), observed)
        # A cold check can have its first and only sample at the end.
        heard = host.inventory_event(None, {**start, "terminal": True})
        cold = {name: row for name in jobs}
        host.inventory_event(heard, dict(event="result", jobs=cold, elapsed=10))
        for prior, changed in (
            (None, result),
            (None, final),
            (hold, result),
            (observed, final),
            (observed, {**result, "elapsed": 16}),
            (observed, {**result, "jobs": {}}),
            (observed, {**result, "jobs": {**jobs, "native-inventory": row}}),
            (observed, {**result, "jobs": {**jobs, "native-inventory-retention": row}}),
            (
                observed,
                {
                    **result,
                    "jobs": {
                        **jobs,
                        "native-inventory": {**ready, "disabled": 0},
                    },
                },
            ),
            (hold, {**final, "priorRequestMs": 1}),
            (hold, {**final, "requestMs": 0}),
            (
                {**final, "terminal": False},
                {**final, "priorRequestMs": 14, "requestMs": 17, "retention": row},
            ),
        ):
            with self.subTest(changed=changed), self.assertRaises(AssertionError):
                host.inventory_event(prior, changed)

    def test_failed_phase_reports_only_fixed_counts(self):
        hidden = "http://secret/key?session=do-not-print"
        sample = [
            hidden,
            "{}",
            "[1]",
            "{",
            "null",
            json.dumps(
                dict(
                    msg="unmapped Prisma error",
                    prismaCode="P1008",
                    reqId=hidden,
                    err=dict(meta=dict(modelName="Session"), message=hidden),
                )
            ),
            json.dumps(
                dict(
                    msg="unmapped Prisma error",
                    prismaCode="P2010",
                    err=dict(meta=dict(modelName="QueueCleanerLog")),
                )
            ),
            json.dumps(dict(msg="unmapped Prisma error", prismaCode=hidden, err=[hidden])),
            json.dumps(
                dict(msg="SQLite read admission timed out", prismaCode="P1008", reqId=hidden)
            ),
            json.dumps(dict(msg="SQLite read admission timed out", prismaCode="P2010", err=hidden)),
            json.dumps(
                dict(msg="SQLite read admission timed out", prismaCode=hidden, msgExtra=hidden)
            ),
            json.dumps(dict(msg="SQLite read admission timed out!", prismaCode="P2010")),
            json.dumps(dict(msg="request failed", err=dict(code="P1008"))),
            json.dumps(
                dict(msg="application error", err=dict(type="RestoreRuntimeAdmissionError"))
            ),
            json.dumps(
                dict(msg="request failed", err=dict(type=hidden, meta={"modelName": hidden}))
            ),
            json.dumps(dict(msg=hidden, prismaCode="P2010", err=dict(type=hidden))),
            json.dumps(
                dict(msg=["unmapped Prisma error"], err=dict(type="RestoreRuntimeAdmissionError"))
            ),
        ]
        result = host.failure_counts("\n".join(sample))
        self.assertEqual(
            result,
            dict(
                unmappedPrisma=3,
                readTimeout=2,
                P1008=1,
                P2010=1,
                P2028=0,
                P2024=0,
                session=1,
                history=1,
                requestFailed=2,
                admission=1,
            ),
        )
        self.assertNotIn(hidden, json.dumps(result))

    def test_three_lifetimes_without_repeated_effects(self):
        for fault in [
            "none",
            "pair",
            "both",
            "lost",
            "lost-logs",
            "drift",
            "oom",
            "cold",
            "mismatch",
            "web-start",
            "web-end",
        ]:
            trace = []
            state = {}
            cid = None

            def docker(verb, *args, **_):
                nonlocal cid
                if verb == "volume":
                    if args[0] == "create":
                        trace.append("volume")
                        return VOLUME
                    self.assertEqual(args, ("rm", VOLUME))
                    trace.append("retire")
                    return ""
                if verb == "create":
                    self.assertEqual("CAPACITY_OBSERVE_PAIRS=1" in args, fault == "both")
                    self.assertEqual(args[args.index("--network") + 1], "none")
                    self.assertEqual(
                        args[args.index("--mount") + 1], f"type=volume,src={VOLUME},dst=/config"
                    )
                    self.assertEqual(args[-1], IMAGE)
                    trace.append(verb)
                    cid = str(trace.count(verb)) * 64
                    state.update(Status="created", Running=False)
                    return cid
                if verb == "cp":
                    self.assertTrue(args[-1].startswith(cid + ":/opt/"))
                    return ""
                self.assertIn(cid, args)
                if verb == "start":
                    state.update(Status="running", Running=True)
                elif verb == "stop":
                    state.update(
                        Status="exited", Running=False, ExitCode=0, OOMKilled=fault == "oom"
                    )
                elif verb == "exec":
                    self.assertEqual(args[:3], (cid, "node", "-e"))
                    if "checkWebHealth" in args[-1]:
                        self.assertIn("/app/runtime-health.cjs", args[-1])
                        trace.append("web")
                        if fault == "web-start" or (fault == "web-end" and "first" in trace):
                            return ""
                    return "ok"
                else:
                    self.assertEqual(verb, "rm")
                    self.assertEqual(state["Status"], "exited")
                trace.append(verb)
                return ""

            def inspect(kind, name):
                if kind == "volume":
                    self.assertEqual(name, VOLUME)
                    return dict(Driver="local", Labels={host.MARK: LABEL}, Options=None)
                self.assertEqual((kind, name), ("container", cid))
                return {
                    **INFO,
                    "Id": cid,
                    "State": state,
                    "Image": "different" if fault == "drift" else IMAGE,
                }

            def exercise(name, mode, phase, arch, data):
                self.assertEqual((name, mode, arch), (cid, "wal", "amd64"))
                self.assertEqual(data.get("simultaneous", False), fault == "both")
                self.assertTrue(state["Running"])
                trace.append(phase)
                if fault in ("lost", "lost-logs"):
                    raise RuntimeError("missing reply")
                if phase != "first":
                    self.assertEqual(data["expected"]["history"], 3 if phase == "second" else 6)
                return {
                    "window": {"cutMs": 1999},
                    "postMs": 1796083201000,
                    "pairs": [
                        dict(
                            slot=n,
                            primary=[0, 4000, 4500],
                            companion=[0, 4000, 4500],
                            edges=[
                                1796083200099 + n * 2,
                                1796083200374 + n * 2,
                                1796083200375 + n * 2,
                            ],
                        )
                        for n in range(120)
                    ],
                    "terminal": {
                        "activity": "a" * 64 if phase == "first" else "b" * 64,
                        "history": 3 if phase == "first" else 6,
                        "heads": int(phase == "check" and fault == "mismatch"),
                    },
                }

            def verify(_data, _journal, summary):
                self.assertEqual(summary["firstActivity"], "a" * 64)
                trace.append("verify")
                if fault == "cold":
                    raise RuntimeError("cold mismatch")
                return "f" * 64

            with (
                self.subTest(fault=fault),
                patch.object(host, "emit") as emitted,
                patch.object(host.time, "monotonic", side_effect=range(0, 20000, 20)),
                patch.object(host.time, "sleep"),
                patch.object(host, "inspect", side_effect=inspect),
                patch.object(host, "docker", side_effect=docker),
                patch.object(host, "exercise", side_effect=exercise),
                patch.object(host, "cold_copy", return_value=b"stopped"),
                patch.object(host, "verify_stopped", side_effect=verify),
                patch.object(host.secrets, "token_hex", side_effect=lambda n: "e" * (2 * n)),
                patch.object(host.subprocess, "run") as command,
            ):
                command.return_value.stdout = logs().encode()
                if fault == "lost-logs":
                    command.side_effect = TimeoutError("do-not-print")
                if fault in ("none", "pair", "both"):
                    short = fault != "none"
                    if short:

                        def output(args, **_kw):
                            body = logs() if "--until" in args else logs() + "\n" + sensor(4002)
                            if fault == "both" and "--until" not in args:
                                for i in range(240):
                                    key = f"{i:08x}"
                                    body += "\n" + json.dumps(
                                        dict(
                                            msg="incoming request",
                                            reqId=key,
                                            time=f"2026-12-01T00:00:00.{i + 100:03d}Z",
                                            req=dict(
                                                method="GET",
                                                url="/api/queue-cleaner/logs?pageSize=25",
                                            ),
                                        )
                                    )
                                    body += "\n" + json.dumps(
                                        dict(msg="request completed", reqId=key, responseTime=42)
                                    )
                                    body += "\nCAPACITY_PHASE " + json.dumps(
                                        [
                                            i,
                                            1796083200100 + i,
                                            10,
                                            20,
                                            30,
                                            40,
                                            20,
                                            -1,
                                            0,
                                            10,
                                            3,
                                            0,
                                            0,
                                            8,
                                            2,
                                            10,
                                            4,
                                            0,
                                            0,
                                            8,
                                            2,
                                            0,
                                            1,
                                        ]
                                    )
                            return type("Output", (), {"stdout": body.encode()})

                        command.side_effect = output
                    host.run(
                        "wal",
                        IMAGE,
                        OPTS,
                        "amd64",
                        REVISION,
                        paired=short,
                        simultaneous=fault == "both",
                    )
                    phases = [
                        call.kwargs["requestPhases"]
                        for call in emitted.call_args_list
                        if "requestPhases" in call.kwargs
                    ]
                    self.assertEqual(
                        [row[0] for pair in phases for row in pair],
                        list(range(240)) if fault == "both" else [],
                    )
                    self.assertEqual("passed" in emitted.call_args.kwargs, not short)
                    self.assertEqual("windowOnly" in emitted.call_args.kwargs, short)
                    self.assertEqual(
                        trace,
                        [
                            "volume",
                            *[
                                step
                                for phase in (("first",) if short else ("first", "second", "check"))
                                for step in (
                                    "create",
                                    "start",
                                    "web",
                                    phase,
                                    "web",
                                    "stop",
                                    "verify",
                                    "rm",
                                )
                            ],
                            "retire",
                        ],
                    )
                else:
                    with self.assertRaises((AssertionError, RuntimeError, TimeoutError)) as failed:
                        host.run("wal", IMAGE, OPTS, "amd64", REVISION)
                    if fault in ("lost", "lost-logs"):
                        self.assertEqual(str(failed.exception), "missing reply")
                        self.assertNotIn("verify", trace)
                        self.assertNotIn("rm", trace)
                        command.assert_called_once()
                        self.assertEqual(
                            command.call_args.args[0], ["docker", "logs", "--tail", "256", cid]
                        )
                        endings = [
                            c.kwargs for c in emitted.call_args_list if "failureTail" in c.kwargs
                        ]
                        self.assertEqual(len(endings), 1)
                        self.assertEqual(endings[0]["step"], "first")
                        self.assertEqual(
                            endings[0]["failureTail"],
                            host.failure_counts(logs()) if fault == "lost" else None,
                        )
                        self.assertNotIn("do-not-print", repr(endings))
                    self.assertNotIn("retire", trace)
                    self.assertEqual(
                        trace.count("start"), {"drift": 0, "mismatch": 3}.get(fault, 1)
                    )
                    self.assertEqual(trace.count("start"), trace.count("stop"))
                    self.assertLessEqual(trace.count("first"), 1)
                    if fault in ("web-start", "web-end"):
                        self.assertEqual(trace.count("first"), int(fault == "web-end"))
                        self.assertNotIn("verify", trace)


if __name__ == "__main__":
    unittest.main()
