import { channel } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';

// Loaded only in the isolated Admission test child. Pause synchronously inside
// the attestation span, before the HTTP handler can send its signed response.
const events = channel('sigilrail.execution.diagnostic.v1');
function pause(event) {
  if (event.role !== 'admission' || event.id !== process.env.TEST_ADMISSION_DIAGNOSTIC_ID ||
      event.phase !== 'activation-attestation' || event.outcome !== 'ok') return;
  events.unsubscribe(pause);
  writeFileSync(process.env.TEST_ADMISSION_PAUSE_FILE, 'signed\n', { flag: 'wx', mode: 0o600 });
  process.kill(process.pid, 'SIGSTOP');
}
events.subscribe(pause);
