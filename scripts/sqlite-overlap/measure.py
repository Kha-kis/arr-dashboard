"""A fresh synthetic bind mount per case. No deployment or external providers."""

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import tempfile
import threading
import time
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone

HERE = Path(__file__).resolve().parent
LABEL = "org.arr-dashboard.scheduler-observation"
ID = r"[0-9a-f]{64}"
LOG_LIMIT = 4 * 1024 * 1024
INSERT = """WITH RECURSIVE a(n) AS (SELECT ? UNION ALL SELECT n+1 FROM a WHERE n<?)
INSERT INTO provider_native_inventory_stage_items(id,passId,domain,nativeId,mediaType,libraryIds,parentNativeId,seasonNumber,episodeNumber,title,externalIds)
SELECT ?||printf('%08d',n),?,'episode',printf('episode-%08d',n),'episode','["section-1"]',printf('series-%06d',n/64),1+n%5,1+n%12,
  printf('Feature-length episode from the controlled history sample %08d',n),printf('{"tvdb":"%08d","imdb":"tt%07d"}',n,n) FROM a"""


def output(**record):
    print(json.dumps(record, separators=(",", ":")), flush=True)


def stamp(days=0):
    t = datetime.now(timezone.utc) + timedelta(days=days)
    # Match the installed adapter. Once a format receipt exists, the app
    # refuses legacy CURRENT_TIMESTAMP and Z-suffixed writes on restart.
    return t.isoformat(timespec="milliseconds")


def one(db, query, args=()):
    [(x,)] = db.execute(query, args)
    return x


def populate(db, goal=460_000_000):
    # The registered account is the only user. These services are disabled.
    # A fresh, non-due config starts the ordinary one-minute Hunt checks.
    assert one(db, "SELECT COUNT(*) FROM User") == 1
    user = one(db, "SELECT id FROM User WHERE username='probe-owner'")
    assert one(db, "SELECT COUNT(*) FROM ServiceInstance") == 0
    assert one(db, "SELECT COUNT(*) FROM hunt_configs") == 0
    assert one(db, "SELECT COUNT(*) FROM queue_cleaner_logs") == 0
    assert one(db, "SELECT COUNT(*) FROM provider_native_inventory_stage_items") == 0
    db.execute("PRAGMA foreign_keys=ON")
    assert one(db, "PRAGMA foreign_keys") == 1
    with db:
        for i in range(6):
            db.execute(
                """INSERT INTO ServiceInstance
               (id,userId,service,label,baseUrl,encryptedApiKey,encryptionIv,enabled,
                connectionGeneration,identityGeneration,createdAt,updatedAt)
                VALUES (?,?,?,?,?,'synthetic','unused',0,1,1,?,?)""",
                (
                    f"s{i}",
                    user,
                    "PLEX" if i == 5 else "SONARR",
                    f"sample-{i}",
                    f"http://127.0.0.1:{12100 + i}",
                    stamp(),
                    stamp(),
                ),
            )
        db.execute(
            """INSERT INTO hunt_configs
            (id, instanceId, huntMissingEnabled, missingIntervalMins, lastMissingHunt, createdAt, updatedAt)
            VALUES ('later','s1',1,1440,?,?,?)""",
            (stamp(), stamp(), stamp()),
        )
        db.execute(
            """INSERT INTO queue_cleaner_logs
            (id, instanceId, status, startedAt) VALUES ('uncertain','s0','running',?)""",
            (stamp(),),
        )
        for name, active in (("live", True), ("old", False)):
            db.execute(
                """INSERT INTO provider_native_inventory_runs
                (id,instanceId,workKey,connectionGeneration,identityGeneration,state,activeSlotKey,
                 claimToken,leaseUntil,createdAt,updatedAt) VALUES (?,'s5','episode',1,1,?,?,?,?,?,?)""",
                (
                    name,
                    "running" if active else "superseded",
                    "s5:episode" if active else None,
                    "fixture" if active else None,
                    stamp(1) if active else None,
                    stamp(-6),
                    stamp(-5),
                ),
            )
            db.execute(
                """INSERT INTO provider_native_inventory_passes
                (id,runId,ordinal,state,createdAt,updatedAt) VALUES (?,?,1,?,?,?)""",
                (
                    name + "-pass",
                    name,
                    "collecting" if active else "complete",
                    stamp(-6),
                    stamp(-5),
                ),
            )
        db.execute(INSERT, (1, 8192, "B-", "live-pass"))
        size = one(db, "PRAGMA page_size")
        total = 0
        while one(db, "PRAGMA page_count") * size < goal:
            assert total < 2_500_000
            db.execute(INSERT, (total + 1, total + 8192, "A-", "old-pass"))
            total += 8192
    return total


def readback(db, mode, seeded):
    assert one(db, "PRAGMA journal_mode") == mode
    assert one(db, "PRAGMA integrity_check") == "ok"
    assert not list(db.execute("PRAGMA foreign_key_check"))
    assert one(db, "SELECT COUNT(*) FROM ServiceInstance WHERE enabled=0") == 6
    assert one(db, "SELECT COUNT(*) FROM hunt_logs") == 0
    assert one(db, "SELECT COUNT(*) FROM queue_cleaner_logs") == 1
    [(state, count, message)] = db.execute(
        "SELECT status,itemsCleaned,message FROM queue_cleaner_logs WHERE id='uncertain'"
    )
    assert count == 0
    assert (
        state == "running" if seeded else state == "error" and "interrupted" in message
    )
    assert one(db, "SELECT COUNT(*) FROM SqliteRestoreStorageBinding") == 1
    epoch = one(db, "SELECT runtimeEpoch FROM RestoreRuntimeControl WHERE id=1")
    assert epoch
    digest = hashlib.sha256()
    # Hash the four protected sets in the same order as the baseline.
    for rows, expected in [
        (db.execute("SELECT * FROM SqliteRestoreStorageBinding ORDER BY id"), 1),
        (
            db.execute(
                "SELECT * FROM provider_native_inventory_runs WHERE id=? ORDER BY id",
                ("live",),
            ),
            1,
        ),
        (
            db.execute(
                "SELECT * FROM provider_native_inventory_passes WHERE id=? ORDER BY id",
                ("live-pass",),
            ),
            1,
        ),
        (
            db.execute(
                "SELECT * FROM provider_native_inventory_stage_items WHERE passId=? ORDER BY id",
                ("live-pass",),
            ),
            8192,
        ),
    ]:
        n = 0
        for row in rows:
            n += 1
            digest.update(json.dumps(row).encode())
            digest.update(b"\n")
        assert n == expected
    old = one(
        db,
        "SELECT COUNT(*) FROM provider_native_inventory_stage_items WHERE passId='old-pass'",
    )
    return epoch, digest.hexdigest(), old


def cold(path, mode, seed=False):
    assert path.resolve() == path and path.is_file() and path.stat().st_nlink == 1
    assert path.stat().st_uid == os.getuid()
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=" + ("rw" if seed else "ro"), uri=True)
    ) as db:
        if seed:
            assert one(db, "PRAGMA journal_mode") == mode
            assert populate(db) > 500_000
        result = readback(db, mode, seed)
    if seed:
        assert path.stat().st_size >= 460_000_000
    return result


def run(*args, stdin="", timeout=30, check=True):
    p = subprocess.run(
        args, input=stdin, capture_output=True, text=True, timeout=timeout
    )
    if check and p.returncode:
        raise RuntimeError("fixture command failed")
    return p.stdout.strip() if check else p


def docker(*args, **kw):
    return run("docker", *args, **kw)


def state(info, cid, label, image, root, uidgid):
    assert re.fullmatch(ID, cid) and info["Id"] == cid
    cfg, h = info["Config"], info["HostConfig"]
    assert cfg["Labels"][LABEL] == label and info["Image"] == image
    assert cfg["User"] == uidgid and info["RestartCount"] == 0
    assert h["NetworkMode"] == "none" and not h["Privileged"] and not h["PortBindings"]
    assert h["CapDrop"] == ["ALL"] and not h["CapAdd"] and h["Memory"] == 2**31
    assert h["SecurityOpt"] in (["no-new-privileges"], ["no-new-privileges:true"])
    assert not h["RestartPolicy"]["Name"] or h["RestartPolicy"]["Name"] == "no"
    [mount] = info["Mounts"]
    assert mount["Type"] == "bind" and mount["Source"] == str(root)
    assert mount["Destination"] == "/config" and mount["RW"] is True
    s = info["State"]
    assert not s["OOMKilled"] and not s["Restarting"] and not s["Dead"]
    return s


def read_logs(cid, since):
    # Bound both the local reader and the bytes kept in memory. A partial
    # log is never evidence of a clean run. The container has already exited.
    with subprocess.Popen(
        ["docker", "logs", "--since", since, cid],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    ) as child:
        timer = threading.Timer(30, child.kill)
        timer.start()
        try:
            data = child.stdout.read(LOG_LIMIT + 1)
            if len(data) > LOG_LIMIT:
                child.kill()
                raise RuntimeError("log limit exceeded")
            assert child.wait() == 0
            return data.decode("utf8")
        finally:
            timer.cancel()
            timer.join()


def check_logs(text):
    # Some due-work checks catch and log a query error inside a successful
    # wrapper. Check a fresh lifetime's own logs, without emitting their text.
    for name in ("Backup", "Queue cleaner", "Library cleanup", "TRaSH sync"):
        assert text.count(f"{name} scheduler started successfully") == 1
    assert (
        text.count("Hunting scheduler started (1 instance(s) with hunting enabled)")
        == 1
    )
    for error in (
        "Tick error",
        "Scheduler tick failed",
        "Error checking/running scheduled backup",
        "Error checking TRaSH sync schedules",
        "Error checking/running scheduled cleanup",
        "Expired library cleanup leases could not be reconciled",
        "Pending cleanup terminal audits could not be recovered",
        "Pending cleanup media-server scans could not be retried",
        "Failed to decay strikes",
        "Queue cleaner tick error",
        "Queue cleaner scheduler tick failed",
        "restore-runtime-authority-lost",
        "native-inventory-retention-failed",
        "native-inventory-retention-tick-failed",
        "native-inventory-scheduler-tick-failed",
    ):
        if error in text:
            output(observedFailure=error)
            raise RuntimeError("scheduled operation failed")


def response_window(fg, hold):
    if fg[0] == 503:
        return "unavailable"
    assert fg[0] == 200 and fg[3]
    # The client timestamps the parsed response and completed rollback in
    # milliseconds. A tie cannot establish the order of those observations.
    observed = fg[1] + fg[2]
    if observed == hold:
        return "release-boundary"
    return "during-lock" if observed < hold else "after-lock"


def validate(m, phase, mode):
    # Emit only bounded, non-sensitive counters from a trusted script.
    assert m["phase"] == phase
    if phase == "open":
        return
    assert re.fullmatch(ID, m["history"])

    def nums(a, n):
        assert isinstance(a, list) and len(a) == n
        assert all(type(x) is int and 0 <= x < 1_000_000 for x in a)

    assert len(m["normal"]) == 5
    for a in m["normal"]:
        nums(a, 2)
    nums([m["readMs"]], 1)
    output(mode=mode, phase=phase, normal=m["normal"], readMs=m["readMs"])
    if phase == "timed":
        assert len(m["tick"]) == 5
        for a in m["tick"]:
            nums(a, 2)
        nums([m["hold"]], 1)
        nums(m["retention"], 3)
        fg = m["foreground"]
        nums(fg[:3], 3)
        assert len(fg) == 4 and type(fg[3]) is bool
        output(
            mode=mode,
            hold=m["hold"],
            foreground=fg,
            arrivals=m["tick"],
            retention=m["retention"],
        )
        prior, current, failures = m["retention"]
        assert 0 < prior < current and failures == 0
        assert 1400 <= m["hold"] <= 2100 and fg[1] < m["hold"]
        assert all(start < m["hold"] for start, _ in m["tick"])
        assert (fg[0] == 200 and fg[3]) or (fg[0] == 503 and not fg[3])
        output(mode=mode, activityResponse=response_window(fg, m["hold"]))


@contextmanager
def owned_start(cid, current, starts):
    # A lost reply can leave the daemon running the container. Reconcile the
    # same ID once, even on a failed first inspect. Never issue a second start.
    initial = None
    try:
        assert docker("start", cid) == cid
        initial = current()
        assert (
            initial["Running"]
            and initial["Pid"] > 0
            and initial["StartedAt"] not in starts
        )
        yield initial
    finally:
        settled = False
        try:
            seen = current()
            start = seen["StartedAt"]
            assert start and start not in starts
            assert initial is None or start == initial["StartedAt"]
            if seen["Running"]:
                assert seen["Status"] == "running" and seen["Pid"] > 0
                assert initial is None or seen["Pid"] == initial["Pid"]
                try:
                    assert docker("stop", "--timeout", "40", cid, timeout=55) == cid
                finally:
                    settled = clean_exit(current(), start)
            else:
                settled = clean_exit(seen, start)
            assert settled
            starts.add(start)
        finally:
            output(settled=settled)


def clean_exit(s, start):
    return (
        s["Status"] == "exited"
        and not s["Running"]
        and s["StartedAt"] == start
        and s["ExitCode"] == 0
        and s["Pid"] == 0
    )


def exercise(temp, image, rev, mode):
    label = secrets.token_hex(16)
    password = "Test-" + secrets.token_hex(16) + "!"
    root = Path(tempfile.mkdtemp(dir=temp, prefix="scheduler-"))
    assert root.parent == temp and root.resolve() == root and not list(root.iterdir())
    assert (
        root.stat().st_uid == os.getuid() > 0 and root.stat().st_mode & 0o777 == 0o700
    )
    assert (
        run("findmnt", "--noheadings", "--output", "FSTYPE", "--target", str(root))
        == "ext4"
    )
    ident = f"{os.getuid()}:{os.getgid()}"
    cid = docker(
        "create",
        "--network",
        "none",
        "--pull",
        "never",
        "--restart",
        "no",
        "--label",
        f"{LABEL}={label}",
        "--user",
        ident,
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "2g",
        "--memory-swap",
        "2g",
        "--mount",
        f"type=bind,src={root},dst=/config",
        "-e",
        "COOKIE_SECURE=false",
        "-e",
        "TRASH_UPDATE_SCHEDULER_ENABLED=false",
        "-e",
        "HEAP_AUTO_SNAPSHOT=0",
        "-e",
        "ARR_BIND_TEST=yes",
        "-e",
        f"SQLITE_JOURNAL_MODE={mode}",
        image,
    )
    assert re.fullmatch(ID, cid)

    def current():
        [item] = json.loads(docker("container", "inspect", cid))
        return state(item, cid, label, image, root, ident)

    def probe():
        test = "fetch('http://127.0.0.1:3001/health').then(async r=>{if(r.ok&&(await r.json()).status==='ok')console.log('ok')}).catch(()=>{})"
        return docker("exec", cid, "node", "-e", test, timeout=15) == "ok"

    assert current()["Status"] == "created"
    starts = set()

    def lifetime(phase):
        with owned_start(cid, current, starts) as initial:
            limit = time.monotonic() + 90
            while not probe():
                assert time.monotonic() < limit
                time.sleep(2)
            source = (HERE / "observe.mjs").read_text("utf8")
            body = source + "\nprocess.stdout.write(JSON.stringify(await observe()));"
            step = docker(
                "exec",
                "-i",
                cid,
                "node",
                "--no-warnings",
                "--input-type=module",
                "-e",
                body,
                phase,
                mode,
                rev,
                stdin=password,
                timeout=210,
                check=False,
            )
            if step.returncode:
                # Report the location, never arbitrary application text or inputs.
                frames = re.findall(r"\[eval\d*\]:(\d{1,5}):\d{1,5}", step.stderr)
                output(mode=mode, observer=phase, lines=[int(n) for n in frames[:3]])
                raise RuntimeError("observation failed")
            result = json.loads(step.stdout)
            validate(result, phase, mode)
            after = current()
            assert (
                after["Running"]
                and after["StartedAt"] == initial["StartedAt"]
                and after["Pid"] == initial["Pid"]
            )
        if phase != "open":
            check_logs(read_logs(cid, initial["StartedAt"]))
            output(mode=mode, phase=phase, schedulerLogsChecked=True)
        return result

    lifetime("open")
    path = root / "prod.db"
    first = cold(path, mode, True)
    output(mode=mode, seeded=first[2], size=path.stat().st_size)
    timed = lifetime("timed")
    middle = cold(path, mode)
    saved = lifetime("cold")
    last = cold(path, mode)
    assert len({first[0], middle[0], last[0]}) == 3
    assert first[1] == middle[1] == last[1]
    assert first[2] > middle[2] and (middle[2] > last[2] or middle[2] == last[2] == 0)
    assert timed["history"] == saved["history"]
    assert current()["Status"] == "exited" and docker("rm", cid) == cid
    assert not docker("ps", "-aq", "--filter", f"label={LABEL}={label}")
    output(
        mode=mode,
        healthy=True,
        protected=8192,
        remaining=[middle[2], last[2]],
        exited=len(starts),
    )

    return response_window(timed["foreground"], timed["hold"])


def require_activity(observed):
    # Validate the pair only after each container has exited and its
    # stopped database has passed all integrity and history checks.
    assert observed == {"wal": "during-lock", "delete": "after-lock"}


def bound_image(info, rev):
    image = info["Id"]
    assert re.fullmatch("sha256:" + ID, image)
    assert info["Architecture"] == "amd64" and info["Os"] == "linux"
    assert info["Config"]["Labels"]["org.opencontainers.image.revision"] == rev
    return image


def main():
    assert (
        os.environ["GITHUB_ACTIONS"] == "true"
        and os.environ["ARR_MEASUREMENT_HOST"] == "github-hosted"
    )
    assert os.environ["GITHUB_REPOSITORY"] == "Kha-kis/arr-dashboard"
    assert (
        os.environ["GITHUB_EVENT_NAME"] == "pull_request"
        and os.environ["GITHUB_RUN_ATTEMPT"] == "1"
    )
    assert (
        os.environ["GITHUB_HEAD_REF"] == "codex/sqlite-session-ext4-949"
        and os.environ["GITHUB_BASE_REF"] == "main"
    )
    rev = os.environ["GITHUB_SHA"]
    assert re.fullmatch("[0-9a-f]{40}", rev) and run("git", "rev-parse", "HEAD") == rev
    temp = Path(os.environ["RUNNER_TEMP"])
    assert temp.resolve() == temp and temp.is_dir() and "," not in str(temp)
    [info] = json.loads(docker("image", "inspect", "arr-dashboard:smoke"))
    image = bound_image(info, rev)
    output(revision=rev, image=image)
    observed = {}
    for mode in ("wal", "delete"):
        observed[mode] = exercise(temp, image, rev, mode)
    require_activity(observed)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("assertions required")
    try:
        main()
    except Exception as exc:
        tb = exc.__traceback__
        while tb.tb_next:
            tb = tb.tb_next
        output(failed=True, line=tb.tb_lineno)
        raise SystemExit(1) from None
