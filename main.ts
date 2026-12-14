// Entrypoint for the pumpfun-replay/v2 paper sprint.
//
// The harness sends a hello, then one batch per slot; for each batch the
// bot replies with the orders it decides on that slot (they fill a couple
// of slots later). All trading logic lives in strategy.ts (MatureFlowIgnition);
// this file only wires it to the vendored SDK shim. The bot is fully
// deterministic: it reads no clock, no environment and no randomness, so
// the two graded executions produce byte-identical order logs.

import { runBot } from './vendor/makefun-bot.ts';
import { MatureFlowIgnition } from './strategy.ts';

const strategy = new MatureFlowIgnition();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
