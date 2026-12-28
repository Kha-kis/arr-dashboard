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
            with patch.dict(img["Config"]["Labels"], {"org.opencontainers.image.revision": "0" * 40}):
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
                    lambda: db.execute("UPDATE provider_native_inventory_runs SET workKey='library'"),
                    lambda: db.execute("UPDATE provider_native_inventory_runs SET instanceId='s'"),
                    lambda: db.execute("UPDATE provider_native_inventory_runs SET connectionGeneration=1"),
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
        for i, bad in enumerate(("s", 1, 2, scope, content, 2, None, None, "pending", "unexpected")):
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
        self.assertEqual((measured["ticks"], measured["reclaimed"], measured["samples"]), (1, 72075, 2))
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
            db.executemany("INSERT INTO queue_cleaner_logs VALUES (?,?,?,?,'completed',1,0,0,0)", rows)
            db.execute("INSERT INTO queue_cleaner_configs VALUES ('one',0,1,?,0,0)", (rows[-1][-1],))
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
            json.dumps(dict(msg="SQLite read admission timed out", prismaCode="P1008", reqId=hidden)),
            json.dumps(dict(msg="SQLite read admission timed out", prismaCode="P2010", err=hidden)),
            json.dumps(dict(msg="SQLite read admission timed out", prismaCode=hidden, msgExtra=hidden)),
            json.dumps(dict(msg="SQLite read admission timed out!", prismaCode="P2010")),
            json.dumps(dict(msg="request failed", err=dict(code="P1008"))),
            json.dumps(dict(msg="application error", err=dict(type="RestoreRuntimeAdmissionError"))),
            json.dumps(dict(msg="request failed", err=dict(type=hidden, meta={"modelName": hidden}))),
            json.dumps(dict(msg=hidden, prismaCode="P2010", err=dict(type=hidden))),
            json.dumps(dict(msg=["unmapped Prisma error"], err=dict(type="RestoreRuntimeAdmissionError"))),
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
                    state.update(Status="exited", Running=False, ExitCode=0, OOMKilled=fault == "oom")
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
                self.assertTrue(state["Running"])
                trace.append(phase)
                if fault in ("lost", "lost-logs"):
                    raise RuntimeError("missing reply")
                if phase != "first":
                    self.assertEqual(data["expected"]["history"], 3 if phase == "second" else 6)
                return {
                    "terminal": {
                        "activity": "a" * 64 if phase == "first" else "b" * 64,
                        "history": 3 if phase == "first" else 6,
                        "heads": int(phase == "check" and fault == "mismatch"),
                    }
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
                if fault == "none":
                    host.run("wal", IMAGE, OPTS, "amd64", REVISION)
                    self.assertEqual(
                        trace,
                        [
                            "volume",
                            *[
                                step
                                for phase in ("first", "second", "check")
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
                        endings = [c.kwargs for c in emitted.call_args_list if "failureTail" in c.kwargs]
                        self.assertEqual(len(endings), 1)
                        self.assertEqual(endings[0]["step"], "first")
                        self.assertEqual(
                            endings[0]["failureTail"],
                            host.failure_counts(logs()) if fault == "lost" else None,
                        )
                        self.assertNotIn("do-not-print", repr(endings))
                    self.assertNotIn("retire", trace)
                    self.assertEqual(trace.count("start"), {"drift": 0, "mismatch": 3}.get(fault, 1))
                    self.assertEqual(trace.count("start"), trace.count("stop"))
                    self.assertLessEqual(trace.count("first"), 1)
                    if fault in ("web-start", "web-end"):
                        self.assertEqual(trace.count("first"), int(fault == "web-end"))
                        self.assertNotIn("verify", trace)


if __name__ == "__main__":
    unittest.main()
