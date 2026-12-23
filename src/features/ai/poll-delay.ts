/** Waits before each status check of a pending AI answer: quick at first (most answers are ready within seconds), then every 5 s. */
const DELAYS_MS = [1000, 2000, 3000];
const STEADY_MS = 5000;

/** `attempt` counts from 0: 1 s, 2 s, 3 s, then 5 s for every later check. */
export function aiPollDelay(attempt: number): number {
  return DELAYS_MS[attempt] ?? STEADY_MS;
}
