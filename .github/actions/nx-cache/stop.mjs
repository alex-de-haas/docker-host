import { rm } from 'node:fs/promises';

const { STATE_url, STATE_shutdownToken, STATE_root } = process.env;
if (STATE_url && STATE_shutdownToken) {
  try {
    const response = await fetch(`${STATE_url}/shutdown`, { method: 'POST',
      headers: { authorization: `Bearer ${STATE_shutdownToken}` }, signal: AbortSignal.timeout(15000) });
    if (response.ok) {
      const m = await response.json();
      console.log(`Nx remote cache downloaded ${m.downloads} entries (${m.bytesDownloaded} bytes) and uploaded ${m.uploads} (${m.bytesUploaded} bytes). Aggregate transfer time: ${m.transferMs} ms.`);
    } else {
      console.log('Nx cache shutdown reached its transfer deadline.');
    }
  } catch {
    console.log('Nx cache process already stopped or unavailable.');
  }
}
if (STATE_root) {
  try {
    await rm(STATE_root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.log('::warning::GitHub task cache staging cleanup did not finish.');
  }
}
