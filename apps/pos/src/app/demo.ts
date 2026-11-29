/**
 * Single switch for the dev/demo boundary. Demo-only controls and credentials
 * must never render when this is false. Kept as a mutable object so tests can
 * exercise the production boundary without rebuilding.
 */
export const demo = {
  build: import.meta.env.DEV,
};
