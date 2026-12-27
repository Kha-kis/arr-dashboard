/** Select coverage before any native fixture is prepared. */
export function selectApiTestPhases(argv, sqliteWorkers = "4") {
	let phase;
	let balancedSqliteShard;
	const vitestArguments = [];
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--phase" || argument.startsWith("--phase=")) {
			if (phase !== undefined) throw new Error("Duplicate API test --phase selection.");
			phase = argument === "--phase" ? argv[++index] : argument.slice("--phase=".length);
			if (!["all", "sqlite", "postgres"].includes(phase))
				throw new Error("API test --phase must be all, sqlite, or postgres.");
		} else if (/^--balanced-sqlite-shard(?:=|$)/.test(argument)) {
			if (
				balancedSqliteShard !== undefined ||
				!/^--balanced-sqlite-shard=(?:[1-4]\/4|[1-6]\/6)$/.test(argument)
			)
				throw new Error(
					"--balanced-sqlite-shard requires one shard from 1/4 to 4/4 or 1/6 to 6/6.",
				);
			balancedSqliteShard = argument.slice("--balanced-sqlite-shard=".length);
		} else if (!["run", "--run"].includes(argument)) vitestArguments.push(argument);
	}
	phase ??= "all";
	if (balancedSqliteShard && (phase !== "sqlite" || vitestArguments.length > 0))
		throw new Error("--balanced-sqlite-shard requires SQLite-only mode without Vitest arguments.");
	if (
		vitestArguments.some(
			(argument) =>
				/^(--watch|--ui)(=|$)/.test(argument) &&
				!["--watch=false", "--ui=false"].includes(argument),
		)
	)
		throw new Error("The API gate is noninteractive so native child exit can be joined.");
	if (!["1", "2", "4"].includes(sqliteWorkers))
		throw new Error("ARR_API_TEST_WORKERS must be 1, 2, or 4.");
	if (phase === "postgres" && vitestArguments.length > 0)
		throw new Error("PostgreSQL-only mode does not accept extra Vitest arguments.");
	return {
		phase,
		vitestArguments,
		...(balancedSqliteShard ? { balancedSqliteShard } : {}),
		sqliteWorkers,
		runSqlite: phase !== "postgres",
		runPostgres: phase !== "sqlite",
	};
}
