"""Compare a file allocation with Vitest discovery and retain the native wrapper result."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from collections import Counter

diagnostic = Path(__file__).resolve().parent
repo = Path.cwd()
api = repo / "apps/api"
lane = int(sys.argv[1])
scratch = Path(os.environ["RUNNER_TEMP"])
# Same provider and Node exclusions as the pinned native SQLite wrapper.
excluded = [
    "src/lib/backup/__tests__/restore-runtime-postgres-client.database.test.ts",
    "src/lib/backup/__tests__/restore-runtime-postgres-application.database.test.ts",
    "src/lib/backup/__tests__/restore-runtime-replacement.postgres.database.test.ts",
    "scripts/sqlite-storage-witness.test.mjs",
    "scripts/native-test-actors.test.mjs",
    "scripts/native-postgres-test-fixture.test.mjs",
    "scripts/api-test-phases.test.mjs",
]
rows = [line.split("\t") for line in (diagnostic / "lanes.tsv").read_text().splitlines()]
all_paths = sorted(path for _, path in rows)
selected = sorted(path for number, path in rows if int(number) == lane)
assert len(set(all_paths)) == len(all_paths) == 880
assert Counter(int(number) for number, _ in rows) == {1: 216, 2: 216, 3: 232, 4: 216}
assert all(path.startswith("src/") and ".." not in Path(path).parts for path in all_paths)

def relative(path):
    return Path(path).resolve().relative_to(api).as_posix()

def discover(filters, output):
    config = scratch / "sqlite-discovery.mjs"
    config.write_text("export default " + json.dumps({
        "root": str(api), "envDir": False, "cacheDir": str(scratch / "discovery-cache")
    }))
    args = ["pnpm", "exec", "vitest", "list", "--filesOnly", "--config", str(config),
            "--json=" + str(output), "--maxWorkers=1"]
    for path in excluded:
        args.extend(["--exclude", path])
    subprocess.run(args + filters, cwd=api, check=True)
    return sorted(relative(item["file"]) for item in json.loads(output.read_text()))

assert discover([], scratch / "all-sqlite.json") == all_paths, "full discovery differs"
assert discover(selected, scratch / "lane-sqlite.json") == selected, "selected discovery differs"
print(f"Verified all {len(all_paths)} paths and {len(selected)} paths for lane {lane}", flush=True)
output = scratch / "vitest-lane-raw.json"
receipt = {"lane": lane, "selected": selected, "files": [], "reason": "wrapper did not finish"}
target = scratch / "sqlite-receipt.json"
target.write_text(json.dumps(receipt))
command = ["pnpm", "--filter", "@arr/api", "run", "test:sqlite", "--reporter=default",
           "--reporter=json", "--outputFile.json=" + str(output), *selected]
native = subprocess.run(command)
receipt["wrapperExit"] = native.returncode
if output.is_file():
    report = json.loads(output.read_text())
    receipt["reportSuccess"] = report["success"]
    receipt["reason"] = "report received"
    for item in report["testResults"]:
        path = relative(item["name"])
        cases = []
        for test in item["assertionResults"]:
            key = json.dumps([*test["ancestorTitles"], test["title"]], ensure_ascii=False).encode()
            cases.append([hashlib.sha256(key).hexdigest(), test["status"]])
        receipt["files"].append({"path": path, "status": item["status"], "cases": cases})
    receipt["files"].sort(key=lambda row: row["path"])
target.write_text(json.dumps(receipt, separators=(",", ":")))
if native.returncode:
    sys.exit(native.returncode)
assert receipt.get("reportSuccess") is True, "incomplete Vitest report"
assert [row["path"] for row in receipt["files"]] == selected, "realized paths differ"
assert all(row["status"] == "passed" for row in receipt["files"]), "file failure"
assert all(state in ("passed", "skipped", "todo") for row in receipt["files"] for _, state in row["cases"])
print(f"Verified {len(selected)} realized files in lane {lane}")
