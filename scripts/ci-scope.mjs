// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: GitHub invokes this script directly outside Turborepo.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const proseFiles = new Set(["README.md", "CHANGELOG.md", "DOCKERHUB.md", "docs/SQLITE-STORAGE.md"]);
const sha = /^[a-f0-9]{40}$/;
const git = (...args) => spawnSync("git", args, { encoding: "utf8" });

function selectDocumentationBase() {
	if (process.env.GITHUB_EVENT_NAME !== "pull_request") return;

	let event;
	try {
		event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
	} catch {
		return;
	}

	const base = event?.pull_request?.base?.sha;
	const head = event?.pull_request?.head?.sha;
	const candidate = process.env.GITHUB_SHA;
	if (![base, head, candidate].every((value) => typeof value === "string" && sha.test(value)))
		return;

	const parents = git("rev-list", "--parents", "-n", "1", "HEAD");
	if (parents.status !== 0 || parents.stdout.trim() !== [candidate, base, head].join(" ")) return;

	// A rename, addition, deletion, type change, or executable bit requires the full checks.
	const diff = git(
		"diff",
		"--raw",
		"-z",
		"--no-abbrev",
		"--no-renames",
		"--no-ext-diff",
		base,
		candidate,
	);
	if (diff.status !== 0 || !diff.stdout.endsWith("\0")) return;
	const entries = diff.stdout.slice(0, -1).split("\0");
	if (
		entries.length % 2 === 0 &&
		entries.every((entry, index) =>
			index % 2 === 0
				? /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/.test(entry)
				: proseFiles.has(entry),
		)
	)
		return base;
}

const base = selectDocumentationBase();
if (base) {
	const check = git("diff", "--check", "--no-ext-diff", base, "HEAD");
	if (check.status !== 0) {
		process.stderr.write(check.stdout + check.stderr);
		process.exit(check.status ?? 1);
	}
}
const mode = base ? "docs" : "full";
appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\n`);
process.stdout.write(`CI mode: ${mode}\n`);
