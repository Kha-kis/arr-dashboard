// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions are intentional literals in this YAML contract.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const workflow = parse(readFileSync(new URL(".github/workflows/ci.yml", root), "utf8"));
const jobs = workflow.jobs;
const smoke = parse(readFileSync(new URL(".github/workflows/docker-smoke.yml", root), "utf8"));
const required = [
	"scope",
	"quality",
	"database-contracts",
	"api-sqlite",
	"api-postgres",
	"web-tests",
	"contracts-and-heap",
	"postgresql-contract",
	"e2e-build",
	"e2e",
	"docker",
];
const runs = (job) => (jobs[job].steps ?? []).map((step) => step.run ?? "").join("\n");
const step = (job, name) => {
	const found = jobs[job]?.steps?.find((item) => item.name === name);
	assert.ok(found, `${job}: ${name} is covered`);
	return found;
};
const expectedActions = new Set([
	"actions/checkout",
	"pnpm/action-setup",
	"actions/setup-node",
	"actions/cache",
	"actions/upload-artifact",
	"actions/download-artifact",
	"docker/setup-buildx-action",
	"docker/login-action",
	"docker/build-push-action",
]);

test("Quality's Turbo cache targets the default local cache directory", () => {
	assert.equal(step("quality", "Cache Turbo build").with.path, ".turbo/cache");
});

test("only main pushes and existing eligible PR bases select qualification", () => {
	assert.deepEqual(workflow.on.push.branches, ["main"]);
	assert.deepEqual(workflow.on.pull_request, { branches: ["main", "release/**", "fix/**"] });
	assert.deepEqual(workflow.on.push["paths-ignore"], [
		"**.md",
		"docs/**",
		".vscode/**",
		"LICENSE",
		".gitignore",
	]);
	assert.deepEqual(workflow.concurrency, {
		group: "ci-${{ github.ref }}",
		"cancel-in-progress": true,
	});
});

test("required check waits for every qualification job in an acyclic graph", () => {
	assert.deepEqual(Object.keys(jobs).sort(), [...required, "lint-and-test"].sort());
	assert.equal(jobs["lint-and-test"].name, "Lint, Type Check & Test");
	assert.equal(jobs["lint-and-test"].if, "always()");
	assert.deepEqual([...jobs["lint-and-test"].needs].sort(), [...required].sort());
	for (const name of required) {
		const dependencies = {
			scope: [],
			quality: ["scope"],
			"api-sqlite": ["scope"],
			e2e: ["scope", "e2e-build"],
		};
		assert.deepEqual(jobs[name].needs ?? [], dependencies[name] ?? ["scope", "quality"]);
		assert.equal(
			jobs[name].if,
			name === "scope" ? undefined : "needs.scope.outputs.mode == 'full'",
		);
		assert.equal(jobs[name]["continue-on-error"], undefined);
	}
});

test("the required result validates both full and explicitly scoped documentation runs", () => {
	const aggregate = step("lint-and-test", "Require every qualification job");
	assert.equal(aggregate.env.NEEDS_JSON, "${{ toJSON(needs) }}");
	const success = Object.fromEntries(required.map((name) => [name, { result: "success" }]));
	success.scope.outputs = { mode: "full" };
	const documentation = Object.fromEntries(required.map((name) => [name, { result: "skipped" }]));
	documentation.scope = { result: "success", outputs: { mode: "docs" } };
	const execute = (input, event = "pull_request") =>
		spawnSync("bash", ["-e", "-o", "pipefail", "-c", aggregate.run], {
			env: {
				PATH: process.env.PATH,
				GITHUB_EVENT_NAME: event,
				NEEDS_JSON: typeof input === "string" ? input : JSON.stringify(input),
			},
			encoding: "utf8",
		});
	assert.equal(execute(success).status, 0);
	assert.equal(execute(success, "push").status, 0);
	assert.equal(execute(documentation).status, 0);
	assert.equal(execute(documentation, "push").status, 1);
	assert.equal(execute({ ...success, scope: documentation.scope }).status, 1);
	assert.equal(execute({ ...documentation, quality: { result: "failure" } }).status, 1);
	for (const name of required) {
		for (const result of ["failure", "cancelled", "skipped", "", "unknown", null]) {
			assert.equal(execute({ ...success, [name]: { result } }).status, 1, `${name}: ${result}`);
		}
		const missing = { ...success };
		delete missing[name];
		assert.equal(execute(missing).status, 1, `missing ${name}`);
		assert.equal(execute({ ...success, [name]: {} }).status, 1, `no result ${name}`);
	}
	for (const invalid of [
		{},
		[],
		null,
		"",
		"not-json",
		{ ...success, extra: { result: "success" } },
	]) {
		assert.equal(execute(invalid).status, 1);
	}
});

test("only verified edits to allowlisted prose use documentation mode", () => {
	const directory = mkdtempSync(join(tmpdir(), "arr-ci-scope-"));
	const eventPath = join(directory, "event.json");
	const outputPath = join(directory, "output");
	const git = (args, input) => {
		const run = spawnSync("git", args, {
			cwd: directory,
			input,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "CI fixture",
				GIT_AUTHOR_EMAIL: "ci-fixture@example.invalid",
				GIT_COMMITTER_NAME: "CI fixture",
				GIT_COMMITTER_EMAIL: "ci-fixture@example.invalid",
			},
		});
		assert.equal(run.status, 0, run.stderr);
		return run.stdout.trim();
	};
	const stage = (file, body, mode = "100644") => {
		const blob = git(["hash-object", "-w", "--stdin"], body);
		git(["update-index", "--add", "--cacheinfo", mode, blob, file]);
	};
	const commitTree = (tree, ...parents) =>
		git(["commit-tree", tree, ...parents.flatMap((sha) => ["-p", sha]), "-m", "CI fixture"]);
	const checkout = step("scope", "Checkout candidate and merge parents");
	assert.deepEqual(checkout.with, { "fetch-depth": 2, "persist-credentials": false });
	const select = step("scope", "Verify scope and check documentation changes");
	assert.equal(select.env.PR_BASE_SHA, "${{ github.event.pull_request.base.sha }}");

	try {
		git(["init", "--quiet", "--object-format=sha1"]);
		stage("README.md", "Old prose\n");
		stage("docs/API-ROUTES.md", "Old documented route\n");
		stage("app.ts", "export {};\n");
		const oldBase = commitTree(git(["write-tree"]));
		stage("scripts/ci-scope.mjs", readFileSync(new URL("scripts/ci-scope.mjs", root), "utf8"));
		const base = commitTree(git(["write-tree"]), oldBase);
		const scenario = (
			apply,
			{
				event = "pull_request",
				fixtureBase = base,
				eventBase = fixtureBase,
				expectedHead,
				input,
			} = {},
		) => {
			git(["read-tree", fixtureBase]);
			apply();
			const tree = git(["write-tree"]);
			const head = commitTree(tree, fixtureBase);
			const preview = commitTree(tree, fixtureBase, head);
			git(["update-ref", "HEAD", preview]);
			writeFileSync(
				eventPath,
				input ??
					JSON.stringify({
						pull_request: { base: { sha: eventBase }, head: { sha: head } },
					}),
			);
			writeFileSync(outputPath, "");
			const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", select.run], {
				cwd: directory,
				encoding: "utf8",
				env: {
					...process.env,
					GITHUB_EVENT_NAME: event,
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_SHA: expectedHead ?? preview,
					GITHUB_OUTPUT: outputPath,
					PR_BASE_SHA: eventBase,
					RUNNER_TEMP: directory,
				},
			});
			assert.equal(run.error, undefined, run.stderr);
			return [run.status, readFileSync(outputPath, "utf8")];
		};
		const prose = () => stage("README.md", "Updated prose.\n");
		assert.deepEqual(scenario(prose), [0, "mode=docs\n"]);
		assert.deepEqual(scenario(prose, { fixtureBase: oldBase }), [0, "mode=full\n"]);
		assert.deepEqual(
			scenario(() => {
				prose();
				stage("scripts/ci-scope.mjs", "throw new Error('untrusted selector');\n");
			}),
			[0, "mode=full\n"],
		);
		assert.deepEqual(scenario(prose, { event: "push" }), [0, "mode=full\n"]);
		assert.deepEqual(scenario(prose, { input: "{bad" }), [0, "mode=full\n"]);
		assert.deepEqual(scenario(prose, { eventBase: "1".repeat(40) }), [0, "mode=full\n"]);
		assert.deepEqual(scenario(prose, { expectedHead: base }), [0, "mode=full\n"]);
		assert.deepEqual(
			scenario(() => {}),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => stage("README.md", "Bad prose \n")),
			[2, ""],
		);
		assert.deepEqual(
			scenario(() => stage("README.md", "Updated prose.\n", "100755")),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => stage("README.md", "other-target.md", "120000")),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => {
				prose();
				stage("app.ts", "export const value = 1;\n");
			}),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => stage("docs/API-ROUTES.md", "Different route\n")),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => git(["update-index", "--force-remove", "README.md"])),
			[0, "mode=full\n"],
		);
		assert.deepEqual(
			scenario(() => {
				git(["update-index", "--force-remove", "README.md"]);
				stage("CHANGELOG.md", "Old prose\n");
			}),
			[0, "mode=full\n"],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("SQLite shards own only SQLite and native PostgreSQL runs once", () => {
	assert.deepEqual(jobs["api-sqlite"].strategy, {
		"fail-fast": false,
		matrix: { shardIndex: [1, 2, 3, 4], shardTotal: [4] },
	});
	const sqlite = step("api-sqlite", "Run API SQLite shard");
	assert.equal(
		sqlite.run,
		"pnpm --filter @arr/api run test:sqlite --balanced-sqlite-shard=${{ matrix.shardIndex }}/${{ matrix.shardTotal }}",
	);
	assert.deepEqual(sqlite.env, { ARR_API_TEST_WORKERS: "1" });
	assert.equal(
		step("api-postgres", "Run native PostgreSQL phases").run,
		"pnpm --filter @arr/api run test:postgres",
	);
	assert.equal(jobs["api-postgres"].strategy, undefined);
	for (const job of required) {
		assert.doesNotMatch(
			runs(job),
			/pnpm (?:run )?test(?:\s|$)/m,
			`no duplicate full suite in ${job}`,
		);
		assert.equal(jobs[job].env?.DATABASE_URL, undefined);
	}
});

test("duration weighting covers the entire discovered SQLite set once in four nonempty shards", async () => {
	const { partitionSqliteTests } = await import("../apps/api/scripts/sqlite-ci-sequencer.mjs");
	const weights = new Map([
		["src/heavy-a.test.ts", 40_000],
		["src/heavy-b.test.ts", 39_000],
		["src/heavy-c.test.ts", 38_000],
		["src/heavy-d.test.ts", 37_000],
		["src/stale-removed.test.ts", 99_000],
	]);
	const files = [
		"src/new.test.ts",
		"src/renamed.test.ts",
		"src/heavy-b.test.ts",
		"src/heavy-d.test.ts",
		"src/heavy-a.test.ts",
		"src/heavy-c.test.ts",
	];
	assert.deepEqual(partitionSqliteTests(files, weights, 4), [
		["src/heavy-a.test.ts"],
		["src/heavy-b.test.ts"],
		["src/heavy-c.test.ts"],
		["src/heavy-d.test.ts", "src/new.test.ts", "src/renamed.test.ts"],
	]);
	const uniform = partitionSqliteTests(files, new Map(), 4);
	assert.deepEqual(uniform, partitionSqliteTests([...files].reverse(), new Map(), 4));
	assert.deepEqual(uniform.flat().sort(), [...files].sort());
	assert.deepEqual(
		uniform.map((shard) => shard.length),
		[2, 2, 1, 1],
	);
	assert.throws(() => partitionSqliteTests([...files, files[0]], weights, 4), /duplicate/i);
	assert.throws(() => partitionSqliteTests(files.slice(0, 3), weights, 4), /nonempty/i);
});

test("the SQLite timing seed is optional and malformed data fails closed", async () => {
	const { loadSqliteDurations } = await import("../apps/api/scripts/sqlite-ci-sequencer.mjs");
	const directory = mkdtempSync(join(tmpdir(), "arr-sqlite-ci-contract-"));
	try {
		const seed = join(directory, "durations.json");
		assert.deepEqual(await loadSqliteDurations(seed), new Map());
		writeFileSync(seed, '{ "src/example.test.ts": 9230 }');
		assert.deepEqual(await loadSqliteDurations(seed), new Map([["src/example.test.ts", 9230]]));
		for (const data of ["[]", "null", '{ "src/example.test.ts": -1 }', "broken"]) {
			writeFileSync(seed, data);
			await assert.rejects(loadSqliteDurations(seed));
		}
		await assert.doesNotReject(loadSqliteDurations());
	} finally {
		rmSync(directory, { recursive: true });
	}
});

test("quality and partition jobs retain every baseline test family", () => {
	for (const name of [
		"check:prisma-generated",
		"test:pr-review-contract",
		"test:ci-workflow",
		"format",
		"lint",
		"typecheck",
	]) {
		assert.ok(runs("quality").includes(`pnpm run ${name}`), name);
	}
	assert.ok(runs("quality").includes("node --test scripts/check-prisma-generated.test.mjs"));
	assert.equal(
		step("quality", "Audit dependencies for vulnerabilities")["continue-on-error"],
		true,
	);
	assert.ok(runs("quality").includes("pnpm exec knip --no-exit-code"));
	assert.equal(
		step("web-tests", "Run web tests").run,
		"pnpm exec turbo run test --filter=@arr/web",
	);
	assert.equal(
		step("web-tests", "Run shared tests").run,
		"pnpm exec turbo run test --filter=@arr/shared",
	);
	for (const command of [
		"pnpm --filter @arr/shared run build",
		"pnpm --filter @arr/api run test:node",
		"pnpm run test:dependency-patches",
		"pnpm run test:jellyfin-authority-contract",
		"pnpm run test:e2e-ui-contract",
		"pnpm --filter @arr/api run test:provider-cache-heap",
	])
		assert.ok(runs("contracts-and-heap").includes(command), command);
	const api = JSON.parse(readFileSync(new URL("apps/api/package.json", root), "utf8"));
	assert.equal(
		api.scripts.test,
		"pnpm --filter @arr/shared build && pnpm run test:node && node scripts/run-api-tests.mjs",
	);
	for (const file of [
		"scripts/native-test-actors.test.mjs",
		"scripts/native-postgres-test-fixture.test.mjs",
		"../../docker/test-admin-recovery.test.cjs",
		"scripts/api-test-phases.test.mjs",
	]) {
		assert.ok(api.scripts["test:node"].includes(file), file);
	}
	assert.equal(
		api.scripts["test:sqlite"],
		"pnpm --filter @arr/shared build && pnpm run build:sqlite-storage-witness && node scripts/run-api-tests.mjs --phase=sqlite",
	);
	assert.equal(
		api.scripts["test:postgres"],
		"pnpm --filter @arr/shared build && node scripts/run-api-tests.mjs --phase=postgres",
	);
	const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
	assert.ok(manifest.scripts.test.endsWith(" && pnpm run test:ci-workflow"));
});

test("explicit SQLite and PostgreSQL persistence contracts keep their native inputs", () => {
	assert.match(
		jobs["database-contracts"].services.postgres.image,
		/^postgres@sha256:[a-f0-9]{64}$/,
	);
	assert.deepEqual(jobs["database-contracts"].services.postgres.env, {
		POSTGRES_USER: "arr_backup_test",
		POSTGRES_PASSWORD: "arr_backup_test",
		POSTGRES_DB: "arr_backup_test",
	});
	assert.doesNotMatch(runs("database-contracts"), /deployment-state-persistence/);
	const contracts = [
		[
			"Run override-route persistence contract (SQLite)",
			"src/routes/trash-guides/__tests__/instance-quality-profile-routes.database.test.ts",
			{ INTEGRATION_TESTS: "1", OVERRIDE_ROUTE_DATABASE_URL: "file:./prisma/test-integration.db" },
		],
		[
			"Run backup round-trip contract on SQLite",
			"src/lib/backup/__tests__/backup-roundtrip.test.ts",
			{ TEST_DB: "true" },
		],
		[
			"Run backup round-trip contract on PostgreSQL",
			"src/lib/backup/__tests__/backup-roundtrip.test.ts",
			{
				TEST_DB: "true",
				TEST_DATABASE_URL:
					"postgresql://arr_backup_test:arr_backup_test@127.0.0.1:5432/arr_backup_test",
			},
		],
	];
	for (const [name, file, env] of contracts) {
		assert.deepEqual(step("database-contracts", name), {
			name,
			run: `pnpm exec vitest run ${file}`,
			"working-directory": "apps/api",
			env,
		});
	}
	assert.match(
		jobs["postgresql-contract"].services.postgres.image,
		/^postgres@sha256:[a-f0-9]{64}$/,
	);
	assert.equal(
		step("postgresql-contract", "Run override-route persistence contract (PostgreSQL)").env
			.OVERRIDE_ROUTE_DATABASE_URL,
		"postgresql://arr_contract:arr_contract_test@127.0.0.1:5432/arr_contract_test",
	);
});

test("manual backup create/download runs once with SQLite database tests enabled", () => {
	const file = "src/routes/__tests__/backup-create-download.integration.test.ts";
	const steps = jobs["database-contracts"].steps;
	const matches = steps.filter((item) => item.run?.includes(file));
	assert.deepEqual(matches, [
		{
			name: "Run manual backup create/download on SQLite",
			run: `pnpm exec vitest run ${file} --reporter=verbose`,
			"working-directory": "apps/api",
			env: { TEST_DB: "true" },
		},
	]);
	const postgres = step("database-contracts", "Run backup round-trip contract on PostgreSQL");
	assert.ok(steps.indexOf(postgres) < steps.indexOf(matches[0]), "preserve PostgreSQL coverage");
});

test("three Playwright shards consume one build for the checked-out revision", () => {
	assert.deepEqual(jobs.e2e.strategy, {
		"fail-fast": false,
		matrix: { shardIndex: [1, 2, 3], shardTotal: [3] },
	});
	assert.ok(
		runs("e2e").includes(
			"pnpm exec playwright test --project=chromium --shard=${{ matrix.shardIndex }}/${{ matrix.shardTotal }}",
		),
	);
	assert.equal(step("e2e-build", "Build all packages (production)").run, "pnpm run build");
	assert.doesNotMatch(runs("e2e"), /pnpm run build|prisma generate/);
	assert.equal(step("e2e", "Setup database").env.DATABASE_URL, "file:./test.db");

	const archive = step("e2e-build", "Archive E2E build");
	const upload = step("e2e-build", "Upload E2E build artifact");
	const download = step("e2e", "Download E2E build artifact");
	const restore = step("e2e", "Restore E2E build");
	assert.deepEqual(upload.with, {
		name: "e2e-build-${{ github.sha }}",
		path: "${{ runner.temp }}/e2e-build.tar.gz",
		"if-no-files-found": "error",
		"compression-level": 0,
		overwrite: true,
		"retention-days": 30,
	});
	assert.deepEqual(download.with, {
		name: upload.with.name,
		path: "${{ runner.temp }}",
	});
	for (const command of [archive.run, restore.run]) {
		assert.match(command, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/);
		assert.match(command, /test -f apps\/api\/dist\/index\.js/);
		assert.match(command, /test -f apps\/web\/\.next\/BUILD_ID/);
		assert.match(command, /test -d packages\/shared\/dist/);
	}
});

test("web and shared each keep their own failing step in one dependency setup", () => {
	assert.equal(jobs["shared-tests"], undefined);
	const steps = jobs["web-tests"].steps;
	assert.equal(steps.filter((item) => item.name === "Install dependencies").length, 1);
	const shared = step("web-tests", "Run shared tests");
	const web = step("web-tests", "Run web tests");
	assert.ok(steps.indexOf(shared) < steps.indexOf(web));
	assert.equal(shared.id, "shared-tests");
	assert.equal(web.if, "success() || steps.shared-tests.outcome == 'failure'");
	assert.equal(shared["continue-on-error"], undefined);
	assert.equal(web["continue-on-error"], undefined);
});

test("CI builds one image for layout, SQLite, PostgreSQL and supervision smoke checks", () => {
	assert.equal(jobs.docker.uses, "./.github/workflows/docker-smoke.yml");
	assert.equal(jobs.docker.steps, undefined);
	assert.deepEqual(jobs.docker.permissions, { contents: "read" });
	assert.deepEqual(smoke.permissions, { contents: "read" });
	const cacheWriter =
		"github.event_name == 'push' && github.ref == 'refs/heads/main' && github.actor != 'dependabot[bot]'";
	assert.deepEqual(jobs.docker.secrets, {
		DOCKERHUB_USERNAME: `\${{ ${cacheWriter} && secrets.DOCKERHUB_USERNAME || '' }}`,
		DOCKERHUB_TOKEN: `\${{ ${cacheWriter} && secrets.DOCKERHUB_TOKEN || '' }}`,
	});
	assert.deepEqual(smoke.on.workflow_call.secrets, {
		DOCKERHUB_USERNAME: { required: false },
		DOCKERHUB_TOKEN: { required: false },
	});
	assert.deepEqual(smoke.on.push.branches, ["feat/v2.9"]);
	assert.deepEqual(smoke.on.pull_request.branches, ["feat/v2.9"]);
	assert.deepEqual(smoke.concurrency, {
		group: "docker-smoke-${{ github.ref }}",
		"cancel-in-progress": true,
	});
	const { build, "smoke-sqlite": sqlite, "smoke-postgres": postgres, supervision } = smoke.jobs;
	assert.deepEqual(Object.keys(smoke.jobs).sort(), [
		"build",
		"cache-capacity",
		"smoke-postgres",
		"smoke-sqlite",
		"supervision",
	]);
	const buildSteps = build.steps.filter((item) =>
		item.uses?.startsWith("docker/build-push-action@"),
	);
	assert.equal(buildSteps.length, 1);
	assert.equal(buildSteps[0].with.platforms, "linux/amd64");
	assert.equal(buildSteps[0].with.load, true);
	assert.equal(buildSteps[0].with.tags, "arr-dashboard:smoke");
	assert.ok(
		build.steps.some(
			(item) =>
				item.run ===
				"docker run --rm --entrypoint sh arr-dashboard:smoke /app/api/validate-runtime.sh",
		),
	);
	const upload = build.steps.find((item) => item.name === "Upload image artifact");
	for (const consumer of [sqlite, postgres, supervision]) {
		assert.equal(consumer.needs, "build");
		assert.equal(consumer["continue-on-error"], undefined);
		assert.equal(
			consumer.steps.find((item) => item.name === "Download image artifact").with.name,
			upload.with.name,
		);
		assert.equal(
			consumer.steps.find((item) => item.name === "Load image").run,
			"docker load -i /tmp/smoke-image.tar",
		);
	}
	assert.equal(postgres.strategy.matrix.postgres.length, 2);
});

test("actions stay immutable under expected owners and registry writes require trusted pushes", () => {
	const seen = new Set();
	for (const job of [...Object.values(jobs), ...Object.values(smoke.jobs)]) {
		for (const item of job.steps ?? []) {
			if (!item.uses) continue;
			assert.match(item.uses, /^[^@]+@[a-f0-9]{40}$/);
			const [action] = item.uses.split("@");
			assert.ok(expectedActions.has(action), `Expected action owner/repository: ${action}`);
			seen.add(action);
		}
	}
	assert.deepEqual([...seen].sort(), [...expectedActions].sort());
	const trustedMain =
		"github.event_name == 'push' && github.ref == 'refs/heads/main' && github.actor != 'dependabot[bot]'";
	const login = smoke.jobs.build.steps.find(
		(item) => item.name === "Log in to Docker Hub (for cache)",
	);
	assert.equal(login.if, trustedMain);
	assert.deepEqual(login.with, {
		username: "${{ secrets.DOCKERHUB_USERNAME }}",
		password: "${{ secrets.DOCKERHUB_TOKEN }}",
	});
	const build = smoke.jobs.build.steps.find((item) => item.name === "Build Docker image");
	assert.equal(
		build.with["cache-to"],
		"${{ " +
			trustedMain +
			" && format('type=registry,ref={0}:buildcache-linux-amd64,mode=max', env.DOCKERHUB_IMAGE) || '' }}",
	);
	assert.equal(build.with.push, false);
});

test("release staging has only a manual trigger and no stable alias operation", () => {
	const stage = parse(readFileSync(new URL(".github/workflows/docker-stage.yml", root), "utf8"));
	assert.deepEqual(Object.keys(stage.on), ["workflow_dispatch"]);
	assert.ok(stage.jobs.qualify, "a terminal qualification job must exist");
	assert.deepEqual(stage.jobs.qualify.needs, ["assemble", "verify"]);
	assert.notEqual(stage.jobs.qualify.if, "always()");
	assert.ok(stage.jobs.verify.needs.includes("build"));
	assert.ok(stage.jobs.assemble.needs.includes("verify"));
	assert.equal(stage.jobs.verify.permissions.packages, undefined);
	assert.equal(stage.jobs.qualify.permissions.packages, undefined);
	const builder = stage.jobs.build.steps.find((step) =>
		step.uses?.startsWith("docker/build-push-action@"),
	);
	assert.equal(builder.with.provenance, "mode=max,version=v1");
	const downloads = (job) =>
		stage.jobs[job].steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"));
	assert.deepEqual(
		downloads("assemble").map((step) => step.with.pattern),
		["build-*"],
	);
	assert.deepEqual(
		downloads("qualify").map((step) => step.with.pattern),
		["qualified-*"],
	);
	const scanner = stage.jobs.verify.steps.find((step) =>
		step.uses?.startsWith("aquasecurity/trivy-action@"),
	);
	assert.equal(String(scanner.with["exit-code"]), "1");
	assert.match(scanner.with["image-ref"], /steps[.].*[.]outputs[.]/);
	const assembly = stage.jobs.assemble.steps.flatMap((step) => step.run?.split("\n") ?? []);
	const create = assembly.filter((line) => line.includes("imagetools create"));
	assert.equal(create.length, 2);
	assert.ok(create.every((line) => line.includes("--prefer-index=false")));
	assert.ok(
		stage.jobs.verify.steps.some(
			(step) =>
				step.if === "always()" && step.with?.name?.startsWith("release-candidate-evidence-"),
		),
	);
	assert.ok(!JSON.stringify(stage).includes("type=raw,value=latest"));
});

test("historical release workflow is an inert manual-only tombstone", () => {
	const legacy = parse(
		readFileSync(new URL(".github/workflows/docker-combined.yml", root), "utf8"),
	);
	assert.equal(legacy.on, "workflow_dispatch");
	assert.deepEqual(legacy.permissions, {});
	assert.deepEqual(legacy.jobs.retired.steps, [{ run: "exit 1" }]);
});

test("stable promotion is a serialized canonical tag workflow with no build", () => {
	const promote = parse(
		readFileSync(new URL(".github/workflows/docker-promote.yml", root), "utf8"),
	);
	assert.deepEqual(Object.keys(promote.on), ["push"]);
	assert.deepEqual(promote.on.push.tags, ["v[0-9]+.[0-9]+.[0-9]+"]);
	assert.equal(promote.concurrency["cancel-in-progress"], false);
	assert.equal(promote.jobs.promote.environment, undefined);
	assert.deepEqual(promote.jobs.promote.needs, ["preflight"]);
	assert.match(promote.jobs.preflight.if, /github[.]event[.]created/);
	assert.match(promote.jobs.preflight.if, /github[.]actor == 'Kha-kis'/);
	assert.equal(promote.jobs.preflight.permissions.packages, undefined);
	const commands = promote.jobs.promote.steps.map((step) => step.run).filter(Boolean);
	assert.deepEqual(commands, ["python3 -B scripts/release_promotion.py promote"]);
	const steps = JSON.stringify(promote.jobs.promote.steps);
	assert.match(steps, /secrets[.]DOCKERHUB_TOKEN/);
	assert.match(steps, /needs[.]preflight[.]outputs[.]selection/);
	assert.doesNotMatch(steps, /STABLE_DOCKERHUB|docker\/build-push-action/);
});

test("release promotion and registry guards fail closed in offline fixtures", () => {
	const command = spawnSync(
		"python3",
		["-B", "-m", "unittest", "discover", "-s", "scripts", "-p", "test_release_*.py"],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(command.status, 0, command.error?.message ?? command.stdout + command.stderr);
});

test("the draft keeps four complete workloads and a separate same-host comparison", () => {
	const job = smoke.jobs["cache-capacity"];
	assert(job.name.includes("${{ matrix.journal }}"));
	assert.deepEqual(job.permissions, { contents: "read" });
	assert.equal(
		job.if,
		[
			"github.event_name == 'pull_request' && github.event.action == 'synchronize'",
			"github.event.number == 1100 && github.event.pull_request.draft",
			"github.repository == 'Kha-kis/arr-dashboard'",
			"github.event.pull_request.head.repo.full_name == github.repository",
			"github.head_ref == 'codex/cache-packaged-comparison' && github.base_ref == 'main'",
			"github.event.before == '4113a5a2271cd2841aa3aea3b32ea2531f7cb257'",
			"github.event.after == github.event.pull_request.head.sha",
			"github.run_attempt == '1'",
		].join(" && "),
	);
	assert.equal(job["timeout-minutes"], 285);
	assert.equal(job["runs-on"], "${{ matrix.runner }}");
	const cells = ["amd64", "arm64"].flatMap((arch) =>
		["wal", "delete"].map((journal) => ({
			series: "candidate",
			arch,
			runner: arch === "amd64" ? "ubuntu-latest" : "ubuntu-24.04-arm",
			journal,
		})),
	);
	assert.deepEqual(job.strategy, {
		"fail-fast": false,
		matrix: { include: [...cells, { ...cells[0], series: "paired" }] },
	});
	assert.deepEqual(job.env, {
		TEST_SERIES: "${{ matrix.series }}",
		TEST_JOURNAL: "${{ matrix.journal }}",
		EXPECTED_ARCH: "${{ matrix.arch }}",
		TEST_REVISION: "29a95a7eee0852d95a8cba7eee4cb66bbd28766c",
		TEST_TREE: "1b62673acb7b1d5f60a1fa91409381249ca0f0d1",
		BASELINE: "76e5c9212676d46dc0e40c8d7f8bac0019f17690",
		BASELINE_TREE: "fd8e4dcb998d3dad1225b99b7edd2f586f5fa5d3",
	});
	assert.equal(job.steps.length, 8);
	const [runner, driver, source, reference, control, builder, image, run] = job.steps;
	assert.equal(runner.if, undefined);
	assert.deepEqual(runner.env, { RUNNER_KIND: "${{ runner.environment }}" });
	assert.deepEqual(runner.run.trimEnd().split("\n"), [
		"set -euo pipefail",
		'test "$RUNNER_KIND" = github-hosted',
		'test "$RUNNER_OS" = Linux',
		'test -z "${DOCKER_CONTEXT:-}"',
		'test -z "${DOCKER_HOST:-}"',
		'active="$(docker context show)"',
		"endpoint=\"$(docker context inspect default --format '{{.Endpoints.docker.Host}}')\"",
		'test "$active" = default',
		'test "$endpoint" = unix:///var/run/docker.sock',
	]);
	assert.equal(driver.uses, smoke.jobs.build.steps[0].uses);
	assert.equal(source.uses, driver.uses);
	assert.equal(reference.uses, driver.uses);
	assert.deepEqual(driver.with, { "fetch-depth": 3, "persist-credentials": false });
	assert.deepEqual(source.with, {
		ref: "${{ env.TEST_REVISION }}",
		path: "capacity-input",
		"persist-credentials": false,
	});
	assert.equal(reference.if, "matrix.series == 'paired'");
	assert.deepEqual(reference.with, {
		ref: "${{ env.BASELINE }}",
		path: "capacity-reference",
		"persist-credentials": false,
	});
	for (const step of [driver, source, control, builder, image, run])
		assert.equal(step.if, undefined);
	assert.deepEqual(control.env, {
		DRAFT_HEAD: "${{ github.event.pull_request.head.sha }}",
		DRAFT_BEFORE: "${{ github.event.before }}",
	});
	assert.deepEqual(control.run.trimEnd().split("\n"), [
		"set -euo pipefail",
		'test "$(git rev-list --parents -1 HEAD)" = "$GITHUB_SHA $TEST_REVISION $DRAFT_HEAD"',
		'test "$(git rev-list --parents -1 HEAD^2)" = "$DRAFT_HEAD $DRAFT_BEFORE"',
		'test "$(git -C capacity-input rev-parse HEAD)" = "$TEST_REVISION"',
		`test "$(git -C capacity-input rev-parse 'HEAD^{tree}')" = "$TEST_TREE"`,
		'input_changes="$(git -C capacity-input status --porcelain)"',
		'test -z "$input_changes"',
		'if [ "$TEST_SERIES" = paired ]; then',
		'  test "$EXPECTED_ARCH/$TEST_JOURNAL" = amd64/wal',
		'  test "$(git -C capacity-reference rev-parse HEAD)" = "$BASELINE"',
		`  test "$(git -C capacity-reference rev-parse 'HEAD^{tree}')" = "$BASELINE_TREE"`,
		'  ref_changes="$(git -C capacity-reference status --porcelain)"',
		'  test -z "$ref_changes"',
		"else",
		'  test "$TEST_SERIES" = candidate',
		"fi",
		"node --test scripts/cache-capacity/fixture.test.mjs scripts/cache-capacity/timer.test.mjs",
		"python3 -I -B scripts/cache-capacity/controls.py",
		"python3 -I -B scripts/cache-capacity/timer_controls.py",
	]);
	assert.equal(
		builder.uses,
		smoke.jobs.build.steps.find((s) => s.uses?.startsWith("docker/setup-buildx-action@")).uses,
	);
	assert.deepEqual(image.run.trimEnd().split("\n"), [
		"set -euo pipefail",
		'docker buildx build --platform "linux/$EXPECTED_ARCH" --load \\',
		'  --build-arg VERSION=smoke-test --build-arg "COMMIT_SHA=$TEST_REVISION" \\',
		"  --tag arr-dashboard:capacity capacity-input",
		'if [ "$TEST_SERIES" = paired ]; then',
		"  docker buildx build --platform linux/amd64 --load \\",
		'    --build-arg VERSION=smoke-test --build-arg "COMMIT_SHA=$BASELINE" \\',
		"    --tag arr-dashboard:reference capacity-reference",
		"fi",
	]);
	assert.deepEqual(run.env, { RUNNER_KIND: "${{ runner.environment }}" });
	assert.deepEqual(run.run.trimEnd().split("\n"), [
		"set -euo pipefail",
		'case "$TEST_SERIES" in',
		"  candidate) python3 -I -B scripts/cache-capacity/compare.py ;;",
		"  paired) python3 -I -B scripts/cache-capacity/paired.py ;;",
		"  *) exit 1 ;;",
		"esac",
	]);
	assert.doesNotMatch(
		JSON.stringify(job),
		/--push|--output|--cache-to|secrets\.|packages:|upload-artifact|continue-on-error|self-hosted|docker\/login/,
	);
});
