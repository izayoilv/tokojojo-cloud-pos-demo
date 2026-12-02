/**
 * Single runtime switch for the dev/demo boundary. Demo-only controls and
 * credentials must never render when this is false. Kept as a mutable object
 * so tests can exercise the production boundary without rebuilding. Demo copy
 * constants live in demoCopy.ts and are compile-time stripped from release
 * bundles; check:demo-bundle verifies the built assets.
 */
export const demo = {
  build: import.meta.env.DEV,
};
