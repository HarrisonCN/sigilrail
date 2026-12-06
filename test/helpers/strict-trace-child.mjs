import { channel } from 'node:diagnostics_channel';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const lag = monitorEventLoopDelay({ resolution: 10 });
const limit = 8192;
let events = [];
let dropped = 0;
lag.enable();
channel('sigilrail.execution.diagnostic.v1').subscribe(event => {
  if (events.length < limit) events.push(event);
  else dropped++;
});
process.on('message', message => {
  if (message !== 'sigilrail-read-strict-trace') return;
  process.send?.({ events, dropped, lag: {
    samples: lag.count, p50Ms: lag.count ? lag.percentile(50) / 1e6 : null,
    p99Ms: lag.count ? lag.percentile(99) / 1e6 : null,
  } });
  events = [];
  dropped = 0;
  lag.reset();
});
// The IPC collector must never keep a failed startup or closed service alive.
process.channel?.unref();
