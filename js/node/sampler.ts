// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

import { Worker } from "node:worker_threads";
import type { SamplerSpawner } from "../core/profile.ts";

export const spawnNodeSampler: SamplerSpawner = (init, onError) => {
	const w = new Worker(new URL("./sampler-entry.ts", import.meta.url), { workerData: init });
	// The sampler never keeps the process alive.
	w.unref();
	w.on("error", onError);
	return {
		stop() {
			const ctl = new Int32Array(init.ctl);
			Atomics.store(ctl, 0, 1);
			Atomics.notify(ctl, 0);
			void w.terminate();
		},
	};
};
