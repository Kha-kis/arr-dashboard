"""An isolated DELETE writer must defer a Plex page without restarting the package."""

from hashlib import sha256
import json
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from cold import digest, ms  # noqa: E402
from compare import (  # noqa: E402
    HEX,
    LIMIT,
    MARK,
    cold_copy,
    docker,
    emit,
    identity,
    inspect,
    validate_container,
)

REVISION = "e477eb339d5dba9d2b582e0191ccd7c0cee863c3"
DEFER = "plex-episode-cache-admission-deferred"
DONE = "plex-episode-cache-refresh-completed"


def cold(payload, seal):
    assert __debug__ and payload.startswith(b"SQLite format 3\x00")
    with TemporaryDirectory() as scratch:
        path = Path(scratch) / "stopped.db"
        path.write_bytes(payload)
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA query_only=ON")
            assert db.execute("PRAGMA journal_mode").fetchall() == [("delete",)]
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            (service,) = db.execute("""
                SELECT s.id, s.service, s.baseUrl, s.enabled, u.username,
                       s.identityStatus, s.identityKind, s.expectedIdentity
                FROM ServiceInstance s LEFT JOIN User u ON u.id=s.userId
            """).fetchall()
            sid = service[0]
            assert sid and service[1:] == (
                "PLEX",
                "http://127.0.0.1:39167",
                1,
                "probe-owner",
                "verified",
                "plex-machine-identifier",
                "capacity-local-plex",
            )
            assert db.execute("SELECT COUNT(*) FROM plex_episode_cache").fetchall() == [
                (1,)
            ]
            db.row_factory = sqlite3.Row

            def one(sql):
                (row,) = db.execute(sql, (sid,)).fetchall()
                return dict(row)

            episode = one("""
                SELECT generationId, itemCount, lastAttemptResult, lastResult
                FROM cache_refresh_status WHERE instanceId=? AND cacheType='plex_episode'
            """)
            parent = one("""
                SELECT generationId, lastAttemptResult
                FROM cache_refresh_status WHERE instanceId=? AND cacheType='plex'
            """)
            row = one("""
                SELECT id, showTmdbId, seasonNumber, episodeNumber, ratingKey, watched, watchCount
                FROM plex_episode_cache WHERE instanceId=?
            """)
            run = one("""
                SELECT id,state,completedAt,parentGenerationId,activeSlotKey,totalUnits,completedUnits
                FROM provider_observation_runs WHERE instanceId=? AND cacheType='plex_episode'
            """)
            assert episode["generationId"] and parent["generationId"]
            assert (
                episode["lastResult"],
                episode["lastAttemptResult"],
                episode["itemCount"],
            ) == (
                "success",
                "partial",
                1,
            )
            assert parent["lastAttemptResult"] == "success"
            assert row["id"] and tuple(row.values())[1:] == (42, 1, 1, "10001", 1, 1)
            assert run["id"] and run["state"] == "complete" and run["completedAt"]
            assert (
                run["parentGenerationId"] == parent["generationId"]
                and run["activeSlotKey"] is None
            )
            assert run["completedUnits"] == run["totalUnits"] == 1
            assert digest([episode, parent, row, run]) == seal
        finally:
            db.close()
        assert path.read_bytes() == payload
        return sha256(payload).hexdigest()


def witness(stream, log, arm, arch):
    assert arm in ("control", "contended")
    ready, window, result = [json.loads(line) for line in stream.splitlines()]
    assert all(type(x) is dict for x in (ready, window, result))
    assert [(x["event"], x["stage"]) for x in (ready, window, result)] == [
        ("ready", "ready"),
        ("window", "window"),
        ("result", "publication"),
    ]
    assert ready["initial"] == result["final"]
    family = ready["initial"]
    assert set(family) == {"supervisor", "web", "api", "launcher"}
    for item in family.values():
        assert set(item) == {"pid", "birth", "parent"}
        assert all(type(n) is int and n > 0 for n in item.values())
    assert len({item["pid"] for item in family.values()}) == 4
    assert family["supervisor"]["parent"] == 1
    assert (
        family["web"]["parent"]
        == family["launcher"]["parent"]
        == family["supervisor"]["pid"]
    )
    assert family["api"]["parent"] == family["launcher"]["pid"]
    assert result["arm"] == arm and result["arch"] == arch
    assert (
        type(result["allLeavesRequests"]) is int
        and result["allLeavesRequests"] == 1
        and result["denied"] == 0
    )
    assert (
        type(result["nativeEpisodePages"]) is int and result["nativeEpisodePages"] >= 0
    )
    assert re.fullmatch(HEX, result["seal"])
    posted, observed = window["posted"], window["observed"]
    acquired, released, first = window["acquired"], window["released"], result["first"]
    assert all(
        type(t) is int
        for t in (
            posted,
            observed,
            acquired,
            released,
            first,
            ready["at"],
            window["at"],
            result["at"],
        )
    )
    assert ready["at"] < posted <= observed < posted + 9000
    assert observed + 32200 <= window["at"] <= result["at"]
    assert first + 2450 <= result["at"]
    if arm == "contended":
        assert posted + 27700 <= acquired < posted + 29500
        assert observed + 32200 <= released <= window["at"] < first
        assert posted + 59000 <= first <= observed + 80000
    else:
        assert acquired == released == 0
        assert posted + 29000 <= first <= observed + 50000
    events = []
    for line in log.splitlines():
        if not line.startswith("{"):
            continue
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if not isinstance(r, dict):
            continue
        stage = r.get("category")
        if not isinstance(stage, str) or not stage.startswith("plex-episode-cache-"):
            continue
        stamp = ms(r["time"]) if isinstance(r["time"], str) else r["time"]
        assert type(stamp) is int and stamp > 0
        assert r["pid"] == ready["initial"]["api"]["pid"] and r["level"] in ("info", 30)
        assert stage in (DEFER, DONE)
        if stage == DEFER:
            assert r["reason"] == "database-busy" and acquired <= stamp <= released
        elif r["complete"] is True:
            assert first <= stamp <= result["at"]
            assert (r["upserted"], r["errors"], r["refreshedShows"]) == (1, 0, 1)
        else:
            assert r["complete"] is False and posted <= stamp <= observed + 2000
            assert r["upserted"] == 0 and r["refreshedShows"] == 0 and r["errors"] == 1
        events.append(
            DEFER if stage == DEFER else ("final" if r["complete"] else "missing")
        )
    assert events == (
        ["missing", DEFER, "final"] if arm == "contended" else ["missing", "final"]
    )
    return result["seal"], dict(
        arm=arm,
        firstAfterMs=first - posted,
        busyMs=released - acquired,
        deferrals=events.count(DEFER),
        completed=1,
        allLeavesRequests=1,
        nativeEpisodePages=result["nativeEpisodePages"],
        processSet=digest(ready["initial"]),
    )


def run(arm, image, arch, rev):
    label = secrets.token_hex(24)
    volume = docker(
        "volume", "create", "--driver", "local", "--label", f"{MARK}={label}"
    )
    assert re.fullmatch(HEX, volume)

    def check_volume():
        v = inspect("volume", volume)
        assert (
            v["Labels"][MARK] == label and v["Driver"] == "local" and not v["Options"]
        )
        assert not docker("ps", "-aq", "--filter", f"volume={volume}")

    check_volume()
    cid = docker(
        "create",
        "--network",
        "none",
        "--label",
        f"{MARK}={label}",
        "--pull",
        "never",
        "--memory",
        str(LIMIT),
        "--memory-swap",
        str(LIMIT),
        "--mount",
        f"type=volume,src={volume},dst=/config",
        "-e",
        "TRASH_UPDATE_SCHEDULER_ENABLED=false",
        "-e",
        "HEAP_AUTO_SNAPSHOT=0",
        "-e",
        "COOKIE_SECURE=false",
        "-e",
        "CAPACITY_FIXTURE=isolated",
        "-e",
        "SQLITE_JOURNAL_MODE=delete",
        image,
    )
    assert re.fullmatch(HEX, cid)

    def current():
        return validate_container(inspect("container", cid), cid, label, volume, image)

    assert current()["Status"] == "created"
    for file in ("timer.mjs", "fixture.mjs"):
        docker("cp", str(HERE / file), cid + ":/opt/" + file)
    emit("delete", arm=arm, image=image, revision=rev, arch=arch, memory=LIMIT)
    assert docker("start", cid) == cid
    started = current()["StartedAt"]

    def alive():
        state = current()
        assert (
            state["Status"] == "running" and state["Running"] and not state["OOMKilled"]
        )
        assert state["StartedAt"] == started

    def ready():
        alive()
        return all(
            docker("exec", "--user", "911:911", cid, "node", "-e", probe, timeout=15)
            == "ok"
            for probe in (
                "fetch('http://127.0.0.1:3001/health').then(async r=>{if(r.ok && (await r.json()).status==='ok')console.log('ok')}).catch(()=>{})",
                "require('/app/runtime-health.cjs').checkWebHealth().then(ok=>{if(ok)console.log('ok')})",
            )
        )

    try:
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            if ready():
                break
            time.sleep(1)
        else:
            raise TimeoutError("readiness")
        data = {
            "key": secrets.token_hex(16),
            "password": "Test-" + secrets.token_hex(16) + "!",
        }
        task = subprocess.run(
            [
                "docker",
                "exec",
                "-i",
                "--user",
                "911:911",
                cid,
                "node",
                "--no-warnings",
                "/opt/timer.mjs",
                arm,
                arch,
                rev,
            ],
            input=json.dumps(data),
            text=True,
            capture_output=True,
            timeout=280,
        )
        if task.returncode != 0:
            # Never publish request data, headers, raw worker output or container logs.
            for line in task.stdout.splitlines():
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if (
                    isinstance(event, dict)
                    and event.get("event") == "http"
                    and type(event.get("code")) is int
                ):
                    emit("delete", arm=arm, http=event["code"])
                if isinstance(event, dict) and event.get("event") == "failed":
                    stage = event.get("stage")
                    if (
                        stage
                        in {
                            "isolation",
                            "ready",
                            "arrange",
                            "arm",
                            "parent",
                            "window",
                            "survival",
                            "publication",
                        }
                        and type(event.get("line")) is int
                    ):
                        emit("delete", arm=arm, failed=stage, line=event["line"])
            raise RuntimeError("attached timer probe failed")
        assert ready()
    finally:
        if current()["Running"]:
            assert docker("stop", "--timeout", "30", cid) == cid
        state = current()
        emit("delete", arm=arm, exit=state["ExitCode"], oom=state["OOMKilled"])
        assert (
            state["Status"] == "exited"
            and state["ExitCode"] == 0
            and not state["OOMKilled"]
        )
        assert state["StartedAt"] == started
    log = subprocess.run(
        ["docker", "logs", cid],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=15,
        check=True,
    ).stdout.decode(errors="replace")
    seal, evidence = witness(task.stdout, log, arm, arch)
    assert current()["Status"] == "exited"
    assert docker("rm", cid) == cid
    check_volume()
    snapshot = cold(cold_copy(volume, image), seal)
    check_volume()
    assert docker("volume", "rm", volume) == volume
    emit("delete", **evidence, seal=seal, cold=snapshot, passed=True)
    return snapshot


if __name__ == "__main__":
    mode, image, _, arch, rev = identity()
    assert arch == "amd64" and mode == "delete" and rev == REVISION
    control = run("control", image, arch, rev)
    contended = run("contended", image, arch, rev)
    assert control != contended
    emit("delete", revision=rev, pair=True)
