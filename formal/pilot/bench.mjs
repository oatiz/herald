// Disabled event site only, not delivery latency. Run in a fresh Bun process.
import assert from "node:assert/strict";
assert.notEqual(process.env.HERALD_PILOT, "1");
const cached = process.env.HERALD_PILOT === "1" ? () => assert.fail() : undefined;
const opts = Array.from({ length: 64 }, (_, i) => ({ value: i }));
const cases = {
	baseline: (opt, x) => x + opt.value,
	observer: (opt, x) => {
		opt.observe?.("Write");
		return x + opt.value;
	},
	cached: (opt, x) => {
		cached?.("Write");
		return x + opt.value;
	},
	dynamic: (opt, x) => {
		if (process.env.HERALD_PILOT === "1") assert.fail();
		return x + opt.value;
	},
};
const samples = Object.fromEntries(Object.keys(cases).map((k) => [k, []]));
const entries = Object.entries(cases);
const calls = 500000;
for (let i = 0; i < 25; i++) {
	entries.push(entries.shift());
	for (const [name, fn] of entries) {
		let sum = 0;
		const start = performance.now();
		for (let j = 0; j < calls; j++) sum = fn(opts[j & 63], sum);
		const ns = ((performance.now() - start) * 1e6) / calls;
		assert.equal(sum, 15749488);
		if (i >= 4) samples[name].push(ns);
	}
}
for (const [name, t] of Object.entries(samples)) {
	t.sort((a, b) => a - b);
	console.log(name, "ns/site p25 median p75", ...[5, 10, 15].map((i) => t[i].toFixed(2)));
}
