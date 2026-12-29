// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Docker sets these values outside Turborepo.
// Optional, process-local measurements. No timers or code in the launcher,
// provider workers, web server, HTTP driver or database reader.
const { isMainThread } = require("node:worker_threads");
if (
	isMainThread &&
	process.env.CAPACITY_FIXTURE === "isolated" &&
	process.env.LAUNCHER_MANAGED === "true" &&
	process.argv[1]?.endsWith("/dist/index.js")
) {
	if (process.env.CAPACITY_OBSERVE_PAIRS === "1") require("./phases.cjs").start(process.argv[1]);
	const sample = () => {
		const { rss, heapUsed } = process.memoryUsage();
		process.stderr.write(
			"CAPACITY_V1 " +
				JSON.stringify({
					t: Date.now(),
					pid: process.pid,
					rss,
					heap: heapUsed,
					maxRssKiB: process.resourceUsage().maxRSS,
				}) +
				"\n",
		);
	};
	sample();
	setInterval(sample, 2000).unref();
}
