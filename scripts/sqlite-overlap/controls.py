"""Run without Docker or networking, with assertions enabled."""

import importlib.util
import io
from contextlib import redirect_stdout
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "measure", Path(__file__).with_name("measure.py")
)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cid = "a" * 64
label = "b" * 32
uid = "1001:1001"
image = "sha256:" + "c" * 64
root = Path("sample")
config = {
    "Id": cid,
    "Image": image,
    "RestartCount": 0,
    "Config": {"Labels": {m.LABEL: label}, "User": uid},
    "Mounts": [
        {"Type": "bind", "Source": str(root), "Destination": "/config", "RW": True}
    ],
    "State": {
        "Status": "running",
        "Dead": False,
        "Restarting": False,
        "OOMKilled": False,
    },
    "HostConfig": {
        "NetworkMode": "none",
        "Privileged": False,
        "PortBindings": {},
        "CapDrop": ["ALL"],
        "CapAdd": None,
        "SecurityOpt": ["no-new-privileges"],
        "Memory": 2**31,
        "RestartPolicy": {"Name": "no"},
    },
}


def check(x):
    return m.state(x, cid, label, image, root, uid)


def reject(fn, *args):
    try:
        fn(*args)
    except (AssertionError, ValueError, KeyError, RuntimeError):
        return
    raise AssertionError("bad input was accepted")


def test_controls():
    assert m.stamp().endswith("+00:00")
    assert len(m.stamp()) == 29
    startup = "\n".join(
        [
            "Hunting scheduler started (1 instance(s) with hunting enabled)",
            "Backup scheduler started successfully",
            "Queue cleaner scheduler started successfully",
            "Library cleanup scheduler started successfully",
            "TRaSH sync scheduler started successfully",
        ]
    )
    m.check_logs(startup)
    reject(m.check_logs, "")
    reject(m.check_logs, startup + startup)
    for err in (
        "Tick error",
        "Error checking TRaSH sync schedules",
        "Error checking/running scheduled backup",
        "Error checking/running scheduled cleanup",
        "Expired library cleanup leases could not be reconciled",
        "Pending cleanup terminal audits could not be recovered",
        "Pending cleanup media-server scans could not be retried",
        "Failed to decay strikes",
        "restore-runtime-authority-lost",
    ):
        with redirect_stdout(io.StringIO()):
            reject(m.check_logs, startup + "\n" + err)
    assert m.response_window([200, 200, 1249, True], 1450) == "during-lock"
    assert m.response_window([200, 200, 1250, True], 1450) == "release-boundary"
    assert m.response_window([200, 200, 1251, True], 1450) == "after-lock"
    assert m.response_window([503, 200, 50, False], 1450) == "unavailable"
    rev = "a" * 40
    descriptor = {
        "Id": image,
        "Architecture": "amd64",
        "Os": "linux",
        "Config": {"Labels": {"org.opencontainers.image.revision": rev}},
    }
    assert m.bound_image(descriptor, rev) == image
    reject(m.bound_image, descriptor, "b" * 40)
    reject(m.bound_image, {**descriptor, "Config": {}}, rev)
    reject(m.bound_image, {**descriptor, "Architecture": "arm64"}, rev)
    reject(m.bound_image, {**descriptor, "Os": "other"}, rev)
    reject(m.bound_image, {**descriptor, "Id": "smoke"}, rev)
    assert check(config)["Status"] == "running"
    for path, bad in [
        (["Id"], "d" * 64),
        (["Image"], "other"),
        (["RestartCount"], 1),
        (["Config", "Labels", m.LABEL], "other"),
        (["Config", "User"], "0:0"),
        (["HostConfig", "NetworkMode"], "host"),
        (["HostConfig", "Privileged"], True),
        (["HostConfig", "CapDrop"], []),
        (["HostConfig", "CapAdd"], ["SYS_ADMIN"]),
        (["HostConfig", "SecurityOpt"], []),
        (["HostConfig", "Memory"], 0),
        (["HostConfig", "PortBindings"], {"3000": []}),
        (["HostConfig", "RestartPolicy", "Name"], "always"),
        (["Mounts"], config["Mounts"] * 2),
        (["Mounts", 0, "Source"], "somewhere"),
        (["Mounts", 0, "Type"], "volume"),
        (["Mounts", 0, "Destination"], "/elsewhere"),
        (["Mounts", 0, "RW"], False),
        (["State", "OOMKilled"], True),
        (["State", "Restarting"], True),
        (["State", "Dead"], True),
    ]:
        probe = deepcopy(config)
        obj = probe
        for k in path[:-1]:
            obj = obj[k]
        obj[path[-1]] = bad
        reject(check, probe)
    record = {
        "phase": "timed",
        "history": "f" * 64,
        "normal": [[1, 6]] * 5,
        "tick": [[240, 5340]] * 5,
        "retention": [10, 20, 0],
        "readMs": 10,
        "hold": 1450,
        "foreground": [200, 490, 409, True],
    }
    with redirect_stdout(io.StringIO()):
        m.validate(record, "timed", "wal")
        m.validate({**record, "foreground": [503, 481, 113, False]}, "timed", "delete")
        for key, value in [
            ("phase", "cold"),
            ("history", "unexpected"),
            ("normal", []),
            ("tick", []),
            ("tick", [["other", 1]] * 5),
            ("retention", [10, 20, 1]),
            ("retention", [10, 10, 0]),
            ("retention", [0, 20, 0]),
            ("hold", 800),
            ("foreground", [200, 1500, 3, True]),
            ("foreground", [500, 0, 40, False]),
            ("foreground", [200, 0, 0, False]),
            ("readMs", -1),
            ("hold", "bad"),
        ]:
            reject(m.validate, {**record, key: value}, "timed", "wal")


def test_activity_gate():
    valid = {"wal": "during-lock", "delete": "after-lock"}
    m.require_activity(valid)
    for mode in valid:
        for elapsed, accepted in [(968, "wal"), (969, None), (970, "delete")]:
            window = m.response_window([200, 481, elapsed, True], 1450)
            pair = {**valid, mode: window}
            if mode == accepted:
                m.require_activity(pair)
            else:
                reject(m.require_activity, pair)
        baseline = m.response_window([503, 481, 113, False], 1449)
        reject(m.require_activity, {**valid, mode: baseline})
        for bad in ("unavailable", "during-lock", "after-lock", "release-boundary"):
            if bad != valid[mode]:
                reject(m.require_activity, {**valid, mode: bad})
        reject(m.require_activity, {mode: valid[mode]})


def test_lifetime():
    running = {"Status": "running", "Running": True, "Pid": 55, "StartedAt": "now"}
    done = {**running, "Status": "exited", "Running": False, "Pid": 0, "ExitCode": 0}
    lost = TimeoutError("simulated lost reply")
    for answers, states, commands, settled in [
        ([cid, cid], [running, running, done], ["start", "stop"], True),
        ([lost, cid], [running, done], ["start", "stop"], True),
        ([cid, cid], [lost, running, done], ["start", "stop"], True),
        ([lost], [lost], ["start"], False),
        ([lost], [{**running, "StartedAt": "old"}], ["start"], False),
        ([cid], [running, {**running, "Pid": 99}], ["start"], False),
        ([cid], [running, {**running, "StartedAt": "other"}], ["start"], False),
        ([cid, lost], [running, running, done], ["start", "stop"], True),
        ([cid, lost], [running, running, running], ["start", "stop"], False),
        (
            [cid, cid],
            [running, running, {**done, "ExitCode": 137}],
            ["start", "stop"],
            False,
        ),
    ]:
        with (
            patch.object(m, "docker", side_effect=answers) as actor,
            patch.object(m, "output") as report,
        ):
            observations = Mock(side_effect=states)
            entered = False
            returned = False
            try:
                with m.owned_start(cid, observations, {"old"}):
                    entered = True
                returned = True
            except (AssertionError, TimeoutError):
                pass
            assert entered == (answers[0] == cid and states[0] == running)
            assert returned == (
                answers == [cid, cid] and states == [running, running, done]
            )
            assert [c.args[0] for c in actor.call_args_list] == commands
            assert all(c.args[-1] == cid for c in actor.call_args_list)
            assert observations.call_count == len(states)
            report.assert_called_once_with(settled=settled)


def test_docker_log_limit():
    with patch.object(m.subprocess, "Popen") as factory:
        child = factory.return_value.__enter__.return_value
        child.wait.return_value = 0
        child.stdout.read.return_value = b"startup"
        assert m.read_logs(cid, "now") == "startup"
        assert factory.call_args.args[0] == ["docker", "logs", "--since", "now", cid]
        child.stdout.read.assert_called_once_with(m.LOG_LIMIT + 1)
        child.stdout.read.return_value = b"x" * (m.LOG_LIMIT + 1)
        reject(m.read_logs, cid, "now")
        child.kill.assert_called_once()
        child.stdout.read.return_value = b"startup"
        child.wait.return_value = 1
        reject(m.read_logs, cid, "now")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("assertions required")
    test_controls()
    test_activity_gate()
    test_lifetime()
    test_docker_log_limit()
    print("Scheduler fixture isolation and readback checks passed.")
