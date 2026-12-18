// Entrypoint for the bars-replay grader: the shim in vendor/ speaks the
// hello/batch/orders protocol on stdin/stdout, strategy.ts decides each bar.

import { runBars } from './vendor/makefun-bars.ts';
import { onBatch } from './strategy.ts';

await runBars({
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
});
