// Loaded by the isolated measurement container only. No application imports,
// new queries, recorded SQL, error text, parameters, credentials or response data.
const { AsyncLocalStorage } = require("node:async_hooks");
const { channel } = require("node:diagnostics_channel");
const { performance } = require("node:perf_hooks");
const { createRequire } = require("node:module");

const micros = (ms) => Math.round(ms * 1000);
const path = "/api/queue-cleaner/logs?pageSize=25";
const marker = "x-capacity-ordinal";

// Synchronous, observation-only wrappers in this disposable process.
// Keep native receiver, arguments, exact return values and thrown objects.
function instrument(Database, scope) {
	const wrapped = new WeakSet();
	const observe = (fn, isPrepare) =>
		function measured(...args) {
			const state = scope.getStore();
			if (!state || state.done) return Reflect.apply(fn, this, args);
			const bucket = state.phase === null ? state.before : state.after;
			const text = isPrepare ? args[0] : this.source;
			const proof =
				typeof text === "string" &&
				/\b(RestoreRuntimeControl|SqliteRestoreStorageBinding)\b/i.test(text);
			const t = performance.now();
			bucket[0]++;
			if (!isPrepare && proof) bucket[1]++;
			if (proof && state.firstBusy >= 0) state.laterProof++;
			try {
				const response = Reflect.apply(fn, this, args);
				if (isPrepare) {
					const proto = Object.getPrototypeOf(response);
					if (!wrapped.has(proto)) {
						wrapped.add(proto);
						for (const name of ["get", "all", "run"]) {
							proto[name] = observe(proto[name], false);
						}
					}
				}
				return response;
			} catch (error) {
				if (error?.code === "SQLITE_BUSY") {
					bucket[2]++;
					// A signed GET may start a best-effort session timestamp update.
					// Count just this busy statement, separately from admission reads.
					if (
						typeof text === "string" &&
						/^\s*UPDATE\b[^;]*\bsessions\b[^;]*\blastAccessedAt\b/i.test(text)
					)
						state.metadataBusy++;
					if (proof) {
						bucket[3]++;
						if (state.firstBusy < 0) state.firstBusy = micros(performance.now() - state.start);
					}
				}
				throw error;
			} finally {
				const elapsed = micros(performance.now() - t);
				bucket[4] += elapsed;
				bucket[5] = Math.max(bucket[5], elapsed);
			}
		};
	Database.prototype.prepare = observe(Database.prototype.prepare, true);
}

function install(load, write) {
	const scope = new AsyncLocalStorage();
	const contexts = new WeakMap();
	let attached = false;
	channel("tracing:fastify.request.handler:start").subscribe(({ request }) => {
		const state = contexts.get(request);
		if (state && state.phase === null) state.phase = micros(performance.now() - state.start);
	});
	channel("fastify.initialization").subscribe(({ fastify }) => {
		fastify.addHook("onRequest", (req, reply, next) => {
			const value = req.headers[marker];
			if (
				req.method !== "GET" ||
				req.url !== path ||
				typeof value !== "string" ||
				!/^(0|[1-9][0-9]{0,2})$/.test(value) ||
				Number(value) >= 240
			)
				return next();
			if (!attached) {
				instrument(load(), scope);
				attached = true;
			}
			const state = {
				start: performance.now(),
				pre: null,
				phase: null,
				sending: null,
				done: false,
				// Calls (including prepare), control executions, busy, control busy,
				// total synchronous microseconds, maximum synchronous microseconds.
				before: [0, 0, 0, 0, 0, 0],
				after: [0, 0, 0, 0, 0, 0],
				firstBusy: -1,
				laterProof: 0,
				metadataBusy: 0,
			};
			contexts.set(req, state);
			const stamp = Date.now();
			// Bound the clock conversion even if descheduled between the samples.
			const stampLag = Math.ceil((performance.now() - state.start) * 1000);
			let last = state.start;
			let gap = 0;
			const tick = () => {
				const now = performance.now();
				gap = Math.max(gap, now - last);
				last = now;
			};
			const timer = setInterval(tick, 5).unref();
			const finish = () => {
				if (state.done) return;
				state.done = true;
				clearInterval(timer);
				tick();
				contexts.delete(req);
				write([
					Number(value),
					stamp,
					state.pre,
					state.phase,
					state.sending,
					micros(last - state.start),
					micros(gap),
					state.firstBusy,
					state.laterProof,
					...state.before,
					...state.after,
					state.metadataBusy,
					stampLag,
				]);
			};
			reply.raw.once("finish", finish);
			reply.raw.once("close", finish);
			scope.run(state, next);
		});
		fastify.addHook("preHandler", (req, _reply, next) => {
			const state = contexts.get(req);
			if (state) state.pre = micros(performance.now() - state.start);
			next();
		});
		fastify.addHook("onSend", (req, _reply, payload, next) => {
			const state = contexts.get(req);
			if (state && state.sending === null) state.sending = micros(performance.now() - state.start);
			next(null, payload);
		});
	});
}

exports.install = install;
exports.start = (entry) =>
	install(
		() => createRequire(entry)("better-sqlite3"),
		(row) => process.stderr.write(`CAPACITY_PHASE ${JSON.stringify(row)}\n`),
	);
