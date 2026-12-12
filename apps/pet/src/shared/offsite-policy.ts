// The server-copy policy values the screen's texts also name. They live here, apart from `service/offsite/`, so the
// screen can read them without importing the service's file and database code; `offsite-schedule.ts` re-exports them.

/** A copy is due this long after the newest copy this PC received. */
export const OFFSITE_INTERVAL_MS = 7 * 24 * 60 * 60_000;
/** Copies kept per server, each of a different server round. */
export const OFFSITE_KEEP_COUNT = 2;
/** Whole days in `OFFSITE_INTERVAL_MS`, for texts. */
export const OFFSITE_INTERVAL_DAYS = OFFSITE_INTERVAL_MS / (24 * 60 * 60_000);
