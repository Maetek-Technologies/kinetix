---
"@maetek/kinetik-client": minor
---

Rideshare test 5 remediation (`#137`, `#142`):

- **`flushOfflineQueue` never retries a refused no-show (behaviour change):** a transition refused with `422 NO_SHOW_WAIT_NOT_ELAPSED` is always removed from the queue and reported in `dropped`. Before, it was kept for retry when no later transition was queued, which could charge the fee minutes after the driver was told no. Later transitions and telemetry of the same session are still sent in the same flush, and `FlushResult.error` is no longer set for this case. The app must tell the driver and re-queue only if they tap No-show again.
