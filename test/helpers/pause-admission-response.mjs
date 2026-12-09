import { channel } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';

// Loaded only in the isolated Admission test child. Pause synchronously inside
// the selected commit or attestation span, before the signed HTTP response.
const events = channel('sigilrail.execution.diagnostic.v1');
function pause(event) {
  if (event.role !== 'admission' || event.id !== process.env.TEST_ADMISSION_DIAGNOSTIC_ID ||
      event.phase !== process.env.TEST_ADMISSION_PAUSE_PHASE || event.outcome !== 'ok') return;
  events.unsubscribe(pause);
  writeFileSync(process.env.TEST_ADMISSION_PAUSE_FILE, event.phase + '\n', { flag: 'wx', mode: 0o600 });
  process.kill(process.pid, 'SIGSTOP');
}
events.subscribe(pause);
