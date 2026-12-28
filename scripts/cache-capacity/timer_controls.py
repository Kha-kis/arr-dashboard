"""Offline controls for the supplemental draft-only timer probe."""

from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import timer  # noqa: E402
from controls import C_ID, IMAGE, INFO, LABEL, VOLUME  # noqa: E402


def trace(arm):
    contended = arm == "contended"
    family = dict(
        supervisor=dict(pid=7, parent=1, birth=600),
        launcher=dict(pid=8, parent=7, birth=620),
        api=dict(pid=9, parent=8, birth=630),
        web=dict(pid=10, parent=7, birth=655),
    )
    first = 70100 if contended else 40100
    records = [
        dict(event="ready", stage="ready", initial=family, at=100),
        dict(
            event="window",
            stage="window",
            at=42520,
            posted=10000,
            observed=10200,
            acquired=37800 if contended else 0,
            released=42500 if contended else 0,
        ),
        dict(
            event="result",
            stage="publication",
            final=deepcopy(family),
            arm=arm,
            arch="amd64",
            allLeavesRequests=1,
            nativeEpisodePages=2,
            denied=0,
            first=first,
            at=first + 3000,
            seal="c" * 64,
        ),
    ]
    events = [
        dict(
            category=timer.DONE,
            time=10100,
            pid=9,
            level="info",
            complete=False,
            errors=1,
            upserted=0,
            refreshedShows=0,
        ),
        dict(
            category=timer.DONE,
            time=first + 65,
            pid=9,
            level="info",
            complete=True,
            errors=0,
            upserted=1,
            refreshedShows=1,
        ),
    ]
    if contended:
        events.insert(
            1,
            dict(
                category=timer.DEFER,
                time=40250,
                pid=9,
                level="info",
                reason="database-busy",
            ),
        )
    return records, events


def wire(rows):
    return "\n".join(map(json.dumps, rows))


def stopped():
    db = sqlite3.connect(":memory:")
    try:
        db.executescript("""
            CREATE TABLE User(id,username);
            INSERT INTO User VALUES ('o','probe-owner');
            CREATE TABLE ServiceInstance(id,service,baseUrl,enabled,userId,identityStatus,identityKind,expectedIdentity);
            INSERT INTO ServiceInstance VALUES('i','PLEX','http://127.0.0.1:39167',1,'o','verified','plex-machine-identifier','capacity-local-plex');
            CREATE TABLE cache_refresh_status(instanceId,cacheType,generationId,itemCount,lastAttemptResult,lastResult);
            INSERT INTO cache_refresh_status VALUES ('i','plex_episode','g',1,'partial','success'),('i','plex','p',1,'success','success');
            CREATE TABLE plex_episode_cache(instanceId,id,showTmdbId,seasonNumber,episodeNumber,ratingKey,watched,watchCount);
            INSERT INTO plex_episode_cache VALUES('i','e',42,1,1,'10001',1,1);
            CREATE TABLE provider_observation_runs(instanceId,cacheType,id,state,completedAt,parentGenerationId,activeSlotKey,totalUnits,completedUnits);
            INSERT INTO provider_observation_runs VALUES('i','plex_episode','r','complete',1,'p',null,1,1);
        """)
        seal = timer.digest(
            [
                dict(
                    generationId="g",
                    itemCount=1,
                    lastAttemptResult="partial",
                    lastResult="success",
                ),
                dict(generationId="p", lastAttemptResult="success"),
                dict(
                    id="e",
                    showTmdbId=42,
                    seasonNumber=1,
                    episodeNumber=1,
                    ratingKey="10001",
                    watched=1,
                    watchCount=1,
                ),
                dict(
                    id="r",
                    state="complete",
                    completedAt=1,
                    parentGenerationId="p",
                    activeSlotKey=None,
                    totalUnits=1,
                    completedUnits=1,
                ),
            ]
        )
        return db.serialize(), seal
    finally:
        db.close()


class TimerControls(unittest.TestCase):
    def test_separate_cold_copy(self):
        payload, seal = stopped()
        self.assertRegex(timer.cold(payload, seal), timer.HEX)
        with self.assertRaises(AssertionError):
            timer.cold(payload, "0" * 64)
        for bad in [
            "UPDATE plex_episode_cache SET watched=0",
            "UPDATE provider_observation_runs SET parentGenerationId='other'",
            "UPDATE cache_refresh_status SET lastAttemptResult='error'",
            "UPDATE ServiceInstance SET identityStatus='pending'",
            "INSERT INTO plex_episode_cache SELECT * FROM plex_episode_cache",
        ]:
            db = sqlite3.connect(":memory:")
            try:
                db.deserialize(payload)
                db.execute(bad)
                db.commit()
                with self.assertRaises(AssertionError):
                    timer.cold(db.serialize(), seal)
            finally:
                db.close()

    def test_evidence(self):
        for arm in ("control", "contended"):
            rows, logs = trace(arm)
            seal, ev = timer.witness(wire(rows), wire(logs), arm, "amd64")
            self.assertEqual(seal, "c" * 64)
            self.assertEqual(
                (ev["allLeavesRequests"], ev["nativeEpisodePages"]), (1, 2)
            )
            self.assertEqual(ev["deferrals"], 1 if arm == "contended" else 0)
        for i, change in [
            (0, {"initial": {}}),
            (1, {"acquired": 0}),
            (1, {"acquired": 40800}),
            (1, {"released": 41300}),
            (2, {"first": 40100}),
            (2, {"allLeavesRequests": 2}),
            (2, {"nativeEpisodePages": -1}),
            (2, {"arm": "control"}),
            (2, {"denied": 1}),
            (2, {"seal": "invalid"}),
            (2, {"event": "failed"}),
        ]:
            rows, logs = trace("contended")
            rows[i].update(change)
            with self.assertRaises(AssertionError):
                timer.witness(wire(rows), wire(logs), "contended", "amd64")
        rows, logs = trace("contended")
        for key in rows[2]["final"]:
            moved = deepcopy(rows)
            moved[2]["final"][key]["birth"] += 1
            with self.assertRaises(AssertionError):
                timer.witness(wire(moved), wire(logs), "contended", "amd64")
        for bad in [logs[::2], logs + logs, [logs[1], logs[0], logs[2]], logs[:-1]]:
            with self.assertRaises(AssertionError):
                timer.witness(wire(rows), wire(bad), "contended", "amd64")
        for i, change in [
            (0, {"errors": 0}),
            (1, {"time": 37700}),
            (1, {"time": 42520}),
            (1, {"pid": 11}),
            (1, {"reason": "maintenance"}),
            (1, {"category": "plex-episode-cache-timer-failed"}),
            (2, {"upserted": 0}),
            (2, {"complete": False}),
            (2, {"errors": 1}),
        ]:
            bad = deepcopy(logs)
            bad[i].update(change)
            with self.assertRaises(AssertionError):
                timer.witness(wire(rows), wire(bad), "contended", "amd64")

    def test_single_lifetime_and_uncertain_exit(self):
        for fault in ("none", "changed", "lost", "stop", "wrong-id", "cold"):
            with self.subTest(fault=fault):
                self.lifecycle(fault)

    def lifecycle(self, fault):
        state = dict(
            Status="created", Running=False, StartedAt="", OOMKilled=False, ExitCode=0
        )
        info = deepcopy(INFO)
        info["State"] = state
        rows, logs = trace("contended")
        payload, seal = stopped()
        rows[2]["seal"] = seal
        actions = []
        stop_args = []

        def inspect(kind, ref):
            if kind == "volume":
                self.assertEqual(ref, VOLUME)
                return dict(Labels={timer.MARK: LABEL}, Driver="local", Options=None)
            self.assertEqual((kind, ref), ("container", C_ID))
            return info

        def engine(*args):
            cmd = args[0]
            actions.append(cmd)
            if cmd == "volume":
                self.assertIn(args[1], ("create", "rm"))
                return VOLUME
            if cmd == "create":
                self.assertEqual(args[args.index("--network") + 1], "none")
                self.assertIn("SQLITE_JOURNAL_MODE=delete", args)
                self.assertEqual(args[-1], IMAGE)
            if cmd == "start":
                state.update(Status="running", Running=True, StartedAt="before")
            if cmd == "stop":
                stop_args.append(args)
                state.update(
                    Status="exited", Running=False, ExitCode=int(fault == "stop")
                )
                if fault == "wrong-id":
                    return "d" * 64
            if cmd == "exec":
                return "ok"
            if cmd == "ps":
                return ""
            if cmd == "cp":
                return ""
            self.assertIn(cmd, ("create", "start", "stop", "rm"))
            return C_ID

        def execute(argv, **kwargs):
            self.assertEqual(argv[0], "docker")
            if argv[1] == "logs":
                return subprocess.CompletedProcess(argv, 0, wire(logs).encode())
            self.assertEqual(argv[1], "exec")
            self.assertEqual(argv[-3:], ["contended", "amd64", timer.REVISION])
            actions.append("work")
            if fault == "changed":
                state.update(StartedAt="after")
            return subprocess.CompletedProcess(argv, int(fault == "lost"), wire(rows))

        with (
            patch.object(timer, "docker", side_effect=lambda *a, **kw: engine(*a)),
            patch.object(timer, "inspect", side_effect=inspect),
            patch.object(
                timer.secrets, "token_hex", side_effect=[LABEL, "e" * 32, "f" * 32]
            ),
            patch.object(timer.subprocess, "run", side_effect=execute),
            patch.object(timer, "emit") as emitted,
            patch.object(
                timer, "cold_copy", return_value=b"" if fault == "cold" else payload
            ),
        ):
            if fault == "none":
                self.assertRegex(
                    timer.run("contended", IMAGE, "amd64", timer.REVISION), timer.HEX
                )
            else:
                with self.assertRaises((AssertionError, RuntimeError)):
                    timer.run("contended", IMAGE, "amd64", timer.REVISION)
            self.assertEqual(actions.count("work"), 1)
            self.assertEqual(stop_args, [("stop", "--timeout", "30", C_ID)])
            if fault == "wrong-id":
                self.assertNotIn("rm", actions)
            self.assertEqual(actions.count("start"), 1)
            self.assertEqual(
                sum(c.kwargs.get("passed", False) for c in emitted.call_args_list),
                int(fault == "none"),
            )


if __name__ == "__main__":
    unittest.main()
