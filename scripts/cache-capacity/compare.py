"""Run one journal against one local, revision-bound image on a disposable hosted runner."""

import json
import os
from pathlib import Path
import platform
import re
import secrets
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from cold import ms, verify_stopped  # noqa: E402

LIMIT = 3 * 1024**3
MARK = "arr.capacity"
HEX = r"[0-9a-f]{64}"


def emit(label, **values):
    print(json.dumps(dict(journal=label, **values), separators=(",", ":")), flush=True)


def docker(*args, timeout=90, raw=False):
    result = subprocess.run(["docker", *args], capture_output=True, timeout=timeout, check=False)
    if result.returncode:
        # Never echo arbitrary service responses, argv, or container logs.
        raise RuntimeError(f"{args[0]} exited {result.returncode}")
    return result.stdout if raw else result.stdout.decode().strip()


def inspect(kind, name):
    result = json.loads(docker("inspect", "--type", kind, name))
    assert len(result) == 1
    return result[0]


def identity():
    if not (__debug__ and sys.flags.isolated and sys.flags.dont_write_bytecode):
        raise RuntimeError("run in isolated mode with assertions enabled")
    assert (
        os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_KIND") == "github-hosted"
    )
    assert os.environ.get("GITHUB_REPOSITORY") == "Kha-kis/arr-dashboard"
    assert os.environ.get("GITHUB_EVENT_NAME") == "pull_request"
    assert os.environ.get("GITHUB_HEAD_REF") == "codex/cache-packaged-comparison"
    assert os.environ.get("GITHUB_RUN_ATTEMPT") == "1"
    assert sys.platform == "linux"
    arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
    assert arch == os.environ["EXPECTED_ARCH"]
    rev = os.environ["TEST_REVISION"]
    assert re.fullmatch("[0-9a-f]{40}", rev)
    assert not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT")
    assert docker("context", "show") == "default"
    assert (
        docker("context", "inspect", "default", "--format", "{{.Endpoints.docker.Host}}")
        == "unix:///var/run/docker.sock"
    )
    image, opts = built_image("arr-dashboard:capacity", rev, arch)
    mode = os.environ["TEST_JOURNAL"]
    assert mode in ("wal", "delete")
    return mode, image, opts, arch, rev


def built_image(tag, rev, arch):
    built = inspect("image", tag)
    assert built["Architecture"] == arch and built["Os"] == "linux"
    assert built["Config"]["Labels"]["org.opencontainers.image.revision"] == rev
    assert re.fullmatch("sha256:" + HEX, built["Id"])
    (opts,) = [
        v.removeprefix("NODE_OPTIONS=")
        for v in built["Config"]["Env"]
        if v.startswith("NODE_OPTIONS=")
    ]
    assert "--max-old-space-size=768" in opts.split()
    return built["Id"], opts


def validate_container(info, cid, label, volume, image):
    assert info["Id"] == cid and info["Image"] == image
    assert info["Config"]["Labels"][MARK] == label
    host = info["HostConfig"]
    assert host["NetworkMode"] == "none" and not host["Privileged"] and not host["PortBindings"]
    assert not host.get("Binds")
    assert host["Memory"] == LIMIT and host["MemorySwap"] == LIMIT
    assert host["RestartPolicy"]["Name"] in ("", "no")
    (mount,) = info["Mounts"]
    assert mount["RW"] is True
    assert (
        mount["Type"] == "volume" and mount["Name"] == volume and mount["Destination"] == "/config"
    )
    assert info["RestartCount"] == 0
    return info["State"]


def summarize(log):
    # Malformed JSON or timestamps must not leak their input to a hosted traceback.
    try:
        return _summarize(log)
    except (ArithmeticError, AttributeError, KeyError, RecursionError, TypeError, ValueError):
        raise AssertionError("invalid capacity metric") from None


def _summarize(log):
    metric = []
    retention = 0
    failures = {}
    ticks = []
    counts = dict(completed=0, superseded=0, incomplete=0, retryable=0)
    for line in log.splitlines():
        if line.startswith("CAPACITY_V1 "):
            reading = json.loads(line.split(" ", 1)[1])
            assert isinstance(reading, dict)
            assert all(counter(reading[k]) for k in ("t", "pid", "rss", "heap", "maxRssKiB"))
            metric.append(reading)
        elif line.startswith("{"):
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            category = event.get("category")
            if category == "native-inventory-retention":
                assert counter(event["deletedRows"])
                retention += event["deletedRows"]
                assert counter(retention)
            elif category == "native-inventory-work":
                stamp = event["time"]
                stamp = ms(stamp) if isinstance(stamp, str) else stamp
                assert counter(stamp) and stamp > 0
                ticks.append(stamp)
                # retryable includes ordinary yields when a slice runs out of pages.
                for name in counts:
                    value = event[name]
                    assert counter(value)
                    counts[name] += value
                    assert counter(counts[name])
            elif category in (
                "native-inventory-slice-overdue",
                "unexpected-execution-error",
                "native-inventory-admission-failed",
                "native-inventory-work-failed",
                "native-inventory-retention-failed",
                "native-inventory-retention-tick-failed",
                "native-inventory-scheduler-tick-failed",
                "native-inventory-tick-failed",
            ):
                failures[category] = failures.get(category, 0) + 1
    assert len(metric) > 0
    assert len({m["pid"] for m in metric}) == 1
    assert all(0 < b["t"] - a["t"] < 30000 for a, b in zip(metric, metric[1:]))
    return dict(
        samples=len(metric),
        heap=max(m["heap"] for m in metric),
        peakRssKiB=max(m["maxRssKiB"] for m in metric),
        ticks=len(ticks),
        dispositions=counts,
        # Count matching lines, never include provider text or query values.
        # A line count is not the number of distinct refused operations.
        pressureLines={
            name: sum(bool(pattern.search(line)) for line in log.splitlines())
            for name, pattern in {
                "busy": re.compile(
                    r"\b(?:SQLITE_BUSY(?:_SNAPSHOT)?|SQLITE_LOCKED|P1008|P2028|P2024)\b|database is locked",
                    re.I,
                ),
                "admission": re.compile(
                    r"Restore runtime admission is unavailable|RestoreRuntimeAdmissionError", re.I
                ),
                "runResult": re.compile(r"run-result-commit"),
            }.items()
        },
        firstTick=ticks[0] if ticks else None,
        reclaimed=retention,
        failures=failures,
        unhandled=bool(
            re.search(
                "uncaught exception|unhandled( promise)? rejection|ERR_UNHANDLED_REJECTION",
                log,
                re.I,
            )
        ),
    )


def failure_counts(log):
    # These are line counts for the tail, not a diagnosis of one request.
    # Count Prisma codes only at their first log site, before generic handling.
    counts = dict(
        unmappedPrisma=0,
        readTimeout=0,
        P1008=0,
        P2010=0,
        P2028=0,
        P2024=0,
        session=0,
        history=0,
        requestFailed=0,
        admission=0,
    )
    for line in log.splitlines():
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(event, dict):
            continue
        message = event.get("msg")
        error = event.get("err")
        if message == "unmapped Prisma error":
            counts["unmappedPrisma"] += 1
            for code in ("P1008", "P2010", "P2028", "P2024"):
                counts[code] += int(event.get("prismaCode") == code)
            meta = error.get("meta") if isinstance(error, dict) else None
            if isinstance(meta, dict):
                counts["session"] += int(meta.get("modelName") == "Session")
                counts["history"] += int(meta.get("modelName") == "QueueCleanerLog")
        elif message == "SQLite read admission timed out":
            counts["readTimeout"] += int(event.get("prismaCode") in ("P1008", "P2010"))
        elif message == "request failed":
            counts["requestFailed"] += 1
        elif message == "application error" and isinstance(error, dict):
            counts["admission"] += int(error.get("type") == "RestoreRuntimeAdmissionError")
    return counts


def cold_copy(volume, image):
    script = (HERE / "stopped.mjs").read_text()
    return docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--user",
        "911:911",
        "--pull",
        "never",
        "-e",
        "CAPACITY_FIXTURE=isolated",
        "--mount",
        f"type=volume,src={volume},dst=/config,readonly",
        "--entrypoint",
        "node",
        image,
        "--input-type=module",
        "-e",
        script,
        raw=True,
    )


def verify_jobs(event):
    # Check exactly what the stdout bridge can emit. A failure may carry
    # free-form messages in the original registry, never in this projection.
    assert set(event) == {
        "event",
        "elapsed",
        "priorRequestMs",
        "requestMs",
        "observedMs",
        "terminal",
        "inventory",
        "retention",
    }

    def valid(n):
        return type(n) is int and 0 <= n <= 2**53 - 1

    assert event["event"] == "jobs" and type(event["terminal"]) is bool
    before, after = event["priorRequestMs"], event["observedMs"]
    assert valid(after) and valid(event["elapsed"]) and after <= event["elapsed"]
    assert valid(event["requestMs"]) and event["requestMs"] <= after
    assert before is None or (valid(before) and before <= event["requestMs"])
    for name in ("inventory", "retention"):
        row = event[name]
        assert isinstance(row, dict) and set(row) == {
            "first",
            "last",
            "runs",
            "failures",
            "disabled",
        }
        assert type(row["disabled"]) is bool
        assert valid(row["runs"]) and valid(row["failures"]) and row["failures"] <= row["runs"]
        first, last = row["first"], row["last"]
        assert (first is last is None) or (valid(first) and valid(last) and first <= last)


def inventory_event(prior, event):
    if event["event"] == "jobs":
        verify_jobs(event)
        if prior is None:
            assert event["priorRequestMs"] is None
        else:
            assert not prior["terminal"]
            assert event["priorRequestMs"] == prior["requestMs"]
            assert event["requestMs"] >= prior["observedMs"]
            for name in ("inventory", "retention"):
                current, older = event[name], prior[name]
                assert current["runs"] >= older["runs"]
                assert current["failures"] >= older["failures"]
                if older["first"] is not None:
                    assert current["first"] == older["first"]
                    assert current["last"] >= older["last"]
        return event

    assert event["event"] == "result"
    assert prior and prior["terminal"]
    assert type(event["elapsed"]) is int and prior["elapsed"] <= event["elapsed"]
    jobs = event.get("jobs")
    assert isinstance(jobs, dict)
    # Revalidate the projected rows. Python equality alone accepts 0 == False.
    rows = {
        "inventory": jobs.get("native-inventory"),
        "retention": jobs.get("native-inventory-retention"),
    }
    verify_jobs({**prior, **rows})
    assert all(prior[name] == row for name, row in rows.items())
    return prior


def counter(n):
    return type(n) is int and 0 <= n <= 2**53 - 1


def verify_timing(event):
    assert set(event) == {"event", "elapsed", "snapshot", "rows"}
    assert counter(event["elapsed"]) and counter(event["snapshot"])
    assert isinstance(event["rows"], list) and len(event["rows"]) == 3
    for row in event["rows"]:
        assert isinstance(row, list) and len(row) == 8
        runs, failures, start, finish, failure, duration, running, admission = row
        assert counter(runs) and counter(failures) and failures <= runs
        assert all(x is None or counter(x) for x in (start, finish, failure, duration))
        assert type(running) is bool and type(admission) is bool


def verify_pair(event, index):
    assert set(event) == {
        "event",
        "elapsed",
        "slot",
        "writer",
        "periodUs",
        "primary",
        "companion",
        "edges",
    }
    assert counter(event["slot"]) and event["slot"] == index < 120
    assert event["writer"] is (index % 4 in (0, 3))
    assert counter(event["elapsed"]) and counter(event["periodUs"]) and event["periodUs"] > 0
    assert isinstance(event["edges"], list) and len(event["edges"]) == 3
    assert all(counter(t) for t in event["edges"])
    began, release, settled = event["edges"]
    assert began < release <= settled
    assert abs(1000 * (release - began) - event["periodUs"]) <= 3000
    left, right = event["primary"], event["companion"]
    for row in (left, right):
        assert isinstance(row, list) and len(row) == 3 and all(counter(x) for x in row)
        assert row[1] <= row[2]
    assert left[0] <= right[0]
    # Preserve every scheduled start, including calls finishing after release.
    return right[0] < min(event["periodUs"], left[0] + left[2])


def verify_pair_failure(event, index):
    assert set(event) == {"event", "elapsed", "slot", "writer", "released", "outcomes"}
    assert event["event"] == "pair-failure" and counter(event["elapsed"])
    assert counter(event["slot"]) and event["slot"] == index < 120
    assert event["writer"] is (index % 4 in (0, 3))
    assert type(event["released"]) is bool
    outcomes = event["outcomes"]
    assert isinstance(outcomes, list) and len(outcomes) == 2
    for side, outcome in enumerate(outcomes):
        assert isinstance(outcome, list) and len(outcome) == 6
        ordinal, status, valid, launch, head, total = outcome
        assert counter(ordinal) and ordinal == index * 2 + side
        assert counter(status) and (status == 0 or 100 <= status <= 599)
        assert type(valid) is bool and (not valid or status == 200)
        assert counter(launch) and counter(total)
        assert type(head) is int and (-1 == head if status == 0 else 0 <= head <= total)
    assert not event["released"] or not all(row[2] for row in outcomes)


def exposure(pair, stages):
    # Ordinals are assigned only after the peer proves the reservation.
    # Both processes use the same host clock. Leave a millisecond on either
    # side of the measured release to avoid guessing at a rounded boundary.
    began, release, settled = pair["edges"]

    def classify(t, lag):
        if t < release - 1:
            return 1
        if t - lag > settled + 1:
            return 0
        return -1

    observed = []
    assert len(stages) == 2
    for side, (stage, name) in enumerate(zip(stages, ("primary", "companion"))):
        ordinal, stamp, _, entry, _, end = stage[:6]
        assert ordinal == 2 * pair["slot"] + side
        launch, _, total = pair[name]
        assert began + launch / 1000 - 2 <= stamp <= began + (launch + total) / 1000 + 2
        # onRequest, actual route handler, response finish. A zero or
        # uncertain overlap remains in the assigned writer/control group.
        observed.append(
            [classify(stamp + delta / 1000, stage[22] / 1000) for delta in (0, entry, end)]
        )
    return observed


def phase_rows(log, start, end):
    # Phase records come only from the diagnostic API preload. Reject incomplete,
    # duplicated or malformed rows. Never echo untrusted output on failure.
    rows = {}
    for line in log.splitlines():
        if not line.startswith("CAPACITY_PHASE "):
            continue
        try:
            row = json.loads(line[15:])
        except (ValueError, RecursionError):
            raise AssertionError("phase record") from None
        assert isinstance(row, list) and len(row) == 23
        assert all(type(v) is int and 0 <= v <= 2**53 - 1 for i, v in enumerate(row) if i != 7)
        ordinal, stamp, pre, entry, sending, end_us, gap, first, later = row[:9]
        assert ordinal < 240 and ordinal not in rows and start < stamp < end
        assert pre <= entry <= sending <= end_us and gap <= end_us
        assert row[22] <= pre + 1  # ceiled conversion bound, rounded pre-handler time
        assert type(first) is int and -1 <= first <= end_us
        for calls, proofs, busy, proof_busy, total, longest in (row[9:15], row[15:21]):
            assert 0 < proofs <= calls and proof_busy <= busy <= calls and longest <= total
        assert row[21] <= row[11] + row[17] - row[12] - row[18]
        assert (first >= 0) == (row[12] + row[18] > 0)
        assert later <= row[9] + row[15] and (first >= 0 or later == 0)
        rows[ordinal] = row
    assert len(rows) == 240
    return [rows[i] for i in range(240)]


def verify_trial(event, index):
    assert set(event) == {"event", "elapsed", "slot", "offset", "heldUs", "primary", "companion"}
    assert counter(event["slot"]) and event["slot"] == index < 96
    assert counter(event["elapsed"]) and counter(event["heldUs"]) and event["heldUs"] > 0
    expected = (None, -13, 13, 0, -13, 0, None, 13, 0, 13, -13, None, 13, None, 0, -13)
    offset = expected[index % len(expected)]
    assert event["offset"] == offset and type(event["offset"]) is type(offset)
    assert (event["companion"] is None) == (offset is None)
    for row in (
        (event["primary"], event["companion"]) if offset is not None else (event["primary"],)
    ):
        assert isinstance(row, list) and len(row) == 3 and all(counter(x) for x in row)
        assert row[1] <= row[2]
    # Keep all assigned observations, even if a delayed launch misses the hold.
    # Compare completion separately. A response after release is still valid.
    return event["primary"][0] < event["heldUs"]


def http_timings(log):
    # Join only unambiguous Activity requests. Keep identifiers and URLs private.
    starts, finishes, duplicates = {}, {}, set()
    for line in log.splitlines():
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(event, dict):
            continue
        key = event.get("reqId")
        if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{8}", key):
            continue
        req = event.get("req")
        if event.get("msg") == "incoming request" and isinstance(req, dict):
            if key in starts:
                duplicates.add(key)
            starts[key] = None
            if (
                req.get("method") == "GET"
                and req.get("url") == "/api/queue-cleaner/logs?pageSize=25"
            ):
                try:
                    stamp = ms(event.get("time"))
                    if counter(stamp):
                        starts[key] = stamp
                except (
                    ValueError,
                    TypeError,
                    AttributeError,
                    OverflowError,
                    OSError,
                    AssertionError,
                ):
                    pass
        if event.get("msg") == "request completed":
            if key in finishes:
                duplicates.add(key)
            duration = event.get("responseTime")
            finishes[key] = None
            if type(duration) in (float, int) and 0 <= duration <= 60000:
                finishes[key] = round(duration * 1000)
    return sorted(
        [stamp, finishes[key]]
        for key, stamp in starts.items()
        if stamp is not None and key not in duplicates and finishes.get(key) is not None
    )


def sample_request(stream, event):
    assert set(event) == {
        "event",
        "elapsed",
        "profile",
        "startMs",
        "headUs",
        "totalUs",
        "rows",
        "pages",
    }
    profile = event["profile"]
    assert event["event"] == "request" and profile in stream
    for k in ("elapsed", "startMs", "headUs", "totalUs", "rows", "pages"):
        assert type(event[k]) is int and 0 <= event[k] <= 2**53 - 1
    assert event["startMs"] <= event["elapsed"] and event["headUs"] <= event["totalUs"]
    assert event["rows"] <= 3 and event["pages"] <= 72
    stream[profile].append(event["totalUs"])


def finish_requests(stream, reported):
    assert len(reported) == len(stream) and {r[0] for r in reported} == stream.keys()
    for profile, count, p95 in reported:
        samples = stream[profile]
        assert samples and type(count) is int and count == len(samples)
        estimate = sorted(samples)[(95 * count - 1) // 100] / 1000
        # Per-request times use microseconds. The result rounds milliseconds to 0.01.
        assert type(p95) in (int, float) and abs(estimate - p95) <= 0.006


def exercise(cid, journal, phase, arch, data):
    args = [
        "docker",
        "exec",
        "-i",
        "--user",
        "911:911",
        cid,
        "node",
        "--no-warnings",
        "/opt/capacity/exercise.mjs",
        journal,
        phase,
        arch,
    ]
    result = None
    sample = None
    timed = False
    cut = post = None
    same = data.get("simultaneous", False)
    assert type(same) is bool
    if same:
        assert data.get("paired") is True and (phase, journal, arch) == ("first", "wal", "amd64")
    verify = verify_pair if same else verify_trial
    expected_trials = 120 if same else 96
    trials = missed = 0
    pairs = []
    http_failure = False
    series = {name: [] for name in ("idle", "normal", "stress", "locked")}
    with subprocess.Popen(
        args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True
    ) as proc:
        proc.stdin.write(json.dumps(data))
        proc.stdin.close()
        for line in proc.stdout:
            event = json.loads(line)
            assert event["event"] in {
                "result",
                "progress",
                "retention",
                "restart",
                "failure",
                "settled",
                "http-failure",
                "pair-failure",
                "jobs",
                "read-recovered",
                "request",
                "trial",
                "timing",
                "window",
                "post",
            }
            assert result is None
            if event["event"] == "failure":
                stage = event.get("stage")
                stages = (
                    "isolation",
                    "readers",
                    "configuration",
                    "restart",
                    "manual",
                    "scheduling",
                    "cooldown",
                    "final",
                )
                location = event.get("lines")
                lines = [
                    v
                    for v in (location[:6] if isinstance(location, list) else [])
                    if isinstance(v, str) and re.fullmatch(r"\.mjs:[0-9]{1,5}:[0-9]{1,5}", v)
                ]
                emit(
                    journal,
                    step=phase,
                    failure=stage if stage in stages else "unknown",
                    lines=lines,
                )
                raise AssertionError("driver failed")
            assert not http_failure
            if event["event"] == "pair-failure":
                assert same and cut and post is None and event["elapsed"] >= cut["elapsed"]
                verify_pair_failure(event, trials)
                emit(journal, step=phase, unusablePair=event)
                http_failure = True
                continue
            if event["event"] == "http-failure":
                status = event.get("status")
                assert type(status) is int and 100 <= status <= 599
                emit(journal, step=phase, httpFailure=status, cooldown=cut is not None)
                http_failure = True
                continue
            if timed:
                assert event["event"] == "timing"
            if event["event"] == "timing":
                assert timed
                verify_timing(event)
                for row, key in zip(event["rows"][1:], ("inventory", "retention")):
                    status = sample[key]
                    assert row[:3] == [status["runs"], status["failures"], status["last"]]
            timed = event["event"] == "jobs"
            if cut is not None:
                assert event["event"] in ("trial", "post", "result")
                assert counter(event["elapsed"]) and event["elapsed"] >= cut["elapsed"]
            if event["event"] == "window":
                assert data.get("paired") is True and phase == "first"
                assert set(event) == {"event", "elapsed", "cutMs"}
                assert counter(event["cutMs"]) and event["cutMs"] > 0
                assert counter(event["elapsed"]) and sample and sample["terminal"]
                assert sample["elapsed"] <= event["elapsed"] and all(series.values())
                cut = event
            if event["event"] == "trial":
                assert cut and post is None
                if not verify(event, trials):
                    missed += 1
                if same:
                    assert event["edges"][0] > (pairs[-1]["edges"][2] if pairs else cut["cutMs"])
                    pairs.append(event)
                trials += 1
            if event["event"] == "post":
                assert cut and post is None and trials == expected_trials
                verify_timing(event)
                assert event["snapshot"] >= cut["cutMs"]
                if same:
                    assert event["snapshot"] >= pairs[-1]["edges"][2]
                for row, key in zip(event["rows"][1:], ("inventory", "retention")):
                    assert row[0] >= sample[key]["runs"] and row[1] == 0
                post = event
            if event["event"] == "request":
                assert data.get("paired") is True
                sample_request(series, event)
            if event["event"] == "result" and data.get("paired"):
                assert cut and post and post["elapsed"] <= event["elapsed"]
                assert trials == expected_trials and missed == 0
                finish_requests(series, event["requests"])
            if event["event"] in ("jobs", "result"):
                sample = inventory_event(sample, event)
            assert data["key"] not in line and data["password"] not in line
            emit(journal, step=phase, record=event)
            if event["event"] == "result":
                assert result is None and event["phase"] == phase and event["arch"] == arch
                assert event["journal"] == journal
                result = event
        assert proc.wait(timeout=15) == 0 and result
    if same:
        return {**result, "window": cut, "postMs": post["snapshot"], "pairs": pairs}
    return {**result, "window": cut} if cut else result


def log_text(cid, *options):
    return subprocess.run(
        ["docker", "logs", *options, cid],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=60,
        check=True,
    ).stdout.decode(errors="replace")


def split_window(cid, journal, phase, log, window):
    # The host and container share CLOCK_REALTIME. Docker's --until limits
    # both streams before computing original peaks, worker totals and pressure.
    cut = window["cutMs"]
    seconds, fraction = divmod(cut, 1000)
    active = log_text(cid, "--until", f"{seconds}.{fraction:03d}")
    before = summarize(active)
    whole = summarize(log)
    assert not whole["unhandled"] and not whole["failures"]
    # A worker can commit before its parent's aggregate log arrives. The
    # committed projection is already empty at the cut. Audit all receipts
    # through shutdown and retain the actual pre-cut count independently.
    assert whole["samples"] > before["samples"]
    assert before["reclaimed"] <= whole["reclaimed"] == 3 * 24025
    timings = http_timings(log)
    emit(
        journal,
        step=phase,
        httpTimings=[row for row in timings if row[0] <= cut],
        trialHttpTimings=[row for row in timings if row[0] > cut],
    )
    emit(journal, step=phase, wholeStats=whole)
    return before


def run(journal, image, opts, arch, rev, *, paired=False, simultaneous=False):
    assert type(paired) is bool and type(simultaneous) is bool
    assert not simultaneous or paired
    if paired:
        assert journal == "wal" and arch == "amd64"
    label = secrets.token_hex(24)
    assert journal in ("wal", "delete")
    volume = docker("volume", "create", "--driver", "local", "--label", f"{MARK}={label}")
    assert re.fullmatch(HEX, volume)

    def check_volume():
        meta = inspect("volume", volume)
        assert meta["Labels"][MARK] == label and meta["Driver"] == "local" and not meta["Options"]

    check_volume()
    data = {"key": secrets.token_hex(16), "password": "Test-" + secrets.token_hex(16) + "!"}
    first_activity = None
    started = time.monotonic()
    if paired:
        data["paired"] = True
    if simultaneous:
        data["simultaneous"] = True
    for phase in ("first",) if paired else ("first", "second", "check"):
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
            "SQLITE_JOURNAL_MODE=" + journal,
            *(("-e", "CAPACITY_OBSERVE_PAIRS=1") if simultaneous else ()),
            "-e",
            "NODE_OPTIONS=" + opts + " --require=/opt/capacity/sample.cjs",
            image,
        )
        assert re.fullmatch(HEX, cid)

        def current():
            return validate_container(inspect("container", cid), cid, label, volume, image)

        assert current()["Status"] == "created"
        docker("cp", str(HERE), cid + ":/opt/capacity")
        emit(journal, step=phase, image=image, revision=rev, arch=arch, memory=LIMIT)
        began = time.monotonic()
        emit(journal, step=phase, startMs=time.time_ns() // 1_000_000)
        docker("start", cid)
        verified = False
        try:
            probe = "fetch('http://127.0.0.1:3001/health').then(async r=>{if(r.ok && (await r.json()).status==='ok')console.log('ok')}).catch(()=>{})"
            # The API can be healthy before the packaged web â†’ /live proxy.
            web_probe = "require('/app/runtime-health.cjs').checkWebHealth().then(ok=>{if(ok)console.log('ok')})"

            def ready():
                return all(
                    docker("exec", cid, "node", "-e", step, timeout=15) == "ok"
                    for step in (probe, web_probe)
                )

            while time.monotonic() - began < 90:
                assert current()["Running"]
                if ready():
                    break
                time.sleep(1)
            else:
                raise TimeoutError("readiness")
            emit(journal, step=phase, readyMs=round((time.monotonic() - began) * 1000))
            result = exercise(cid, journal, phase, arch, data)
            assert current()["Running"] and ready()
            verified = True
        finally:
            if current()["Running"]:
                docker("stop", "--time", "30", cid)
            state = current()
            emit(journal, step=phase, taskExit=state["ExitCode"], oom=state["OOMKilled"])
            assert state["Status"] == "exited" and state["ExitCode"] == 0 and not state["OOMKilled"]
            if not verified:
                # Never mask a failed workload, retry a request, or emit raw logs.
                try:
                    tail = subprocess.run(
                        ["docker", "logs", "--tail", "256", cid],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        timeout=15,
                        check=True,
                    ).stdout.decode(errors="replace")
                    counts = failure_counts(tail)
                except (OSError, subprocess.SubprocessError, TimeoutError):
                    counts = None
                emit(journal, step=phase, failureTail=counts)
        # Read both streams locally, publish only the allowlisted numeric summary.
        log = log_text(cid)
        stats = (
            split_window(cid, journal, phase, log, result["window"]) if paired else summarize(log)
        )
        if simultaneous:
            stages = phase_rows(log, result["window"]["cutMs"], result["postMs"])
            timings = [row for row in http_timings(log) if row[0] > result["window"]["cutMs"]]
            assert len(timings) == len(stages)
            for slot in range(120):
                # One-to-one by driver ordinal. The earlier of two server
                # arrivals is not necessarily the first request sent.
                stamps = sorted(r[1] for r in stages[2 * slot : 2 * slot + 2])
                arrivals = timings[2 * slot : 2 * slot + 2]
                assert all(
                    result["pairs"][slot]["edges"][0] - 2 <= a[0] <= v + 2
                    for v, a in zip(stamps, arrivals)
                )
                matched = stages[2 * slot : 2 * slot + 2]
                emit(
                    journal,
                    step=phase,
                    requestPhases=matched,
                    beforeRelease=exposure(result["pairs"][slot], matched),
                )
        emit(journal, step=phase, stats=stats)
        assert not stats["unhandled"] and not stats["failures"]
        if phase != "check":
            assert stats["ticks"] > 0
            if not paired:
                assert stats["reclaimed"] == 3 * 24025
        expected = result["terminal"]
        if phase == "check":
            assert data["expected"] == expected
        check_volume()
        if phase == "first":
            first_activity = expected["activity"]
        digest = verify_stopped(
            cold_copy(volume, image), journal, {**expected, "firstActivity": first_activity}
        )
        emit(
            journal,
            step=phase,
            cold=digest,
            history=expected["history"],
            snapshots=expected["heads"],
        )
        data["expected"] = expected
        assert current()["Status"] == "exited"
        docker("rm", cid)
    check_volume()
    docker("volume", "rm", volume)
    duration = round(time.monotonic() - started)
    if paired:
        emit(journal, windowOnly=True, seconds=duration)
    else:
        emit(journal, passed=True, seconds=duration)


if __name__ == "__main__":
    run(*identity())
