import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { cleanupThrowawayResources, watchSpawnErrors } from "./spawn.mjs";

test("cleanup rejects when podman resources remain", async () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    await assert.rejects(
      () =>
        cleanupThrowawayResources({
          container: "c1",
          volume: "v1",
          attempts: 2,
          wait: async () => {},
          runCommand: async (command, args) => {
            if (args[0] === "rm" || args[1] === "rm") {
              throw new Error("rm failed");
            }
            if (args[0] === "container" || args[0] === "volume") {
              return { stdout: "", stderr: "" };
            }
            throw new Error(`unexpected ${command} ${args.join(" ")}`);
          },
        }),
      /Cleanup could not remove/,
    );
    assert.ok(
      logged.some(
        (line) =>
          line.includes("cleanup podman") ||
          line.includes("Cleanup podman") ||
          line.includes("rm failed"),
      ),
    );
  } finally {
    console.error = originalError;
  }
});

test("cleanup succeeds when resources are already absent", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    await cleanupThrowawayResources({
      container: "c1",
      volume: "v1",
      attempts: 1,
      wait: async () => {},
      runCommand: async (_command, args) => {
        if (args[0] === "rm" || args[1] === "rm") {
          throw new Error("no such resource");
        }
        throw new Error("resource does not exist");
      },
    });
  } finally {
    console.error = originalError;
  }
});

test("cleanup rejects when stopping the API process fails", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      () =>
        cleanupThrowawayResources({
          container: "c1",
          volume: "v1",
          attempts: 1,
          wait: async () => {},
          stopApi: async () => {
            throw new Error("api did not stop");
          },
          runCommand: async (_command, args) => {
            if (args[0] === "rm" || args[1] === "rm") {
              throw new Error("absent");
            }
            throw new Error("absent");
          },
        }),
      /api did not stop/,
    );
  } finally {
    console.error = originalError;
  }
});

test("spawn error events are captured without an unhandled error event", () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const child = new EventEmitter();
    const state = watchSpawnErrors(child);
    const error = new Error("spawn pnpm ENOENT");
    child.emit("error", error);
    assert.equal(state.error, error);
  } finally {
    console.error = originalError;
  }
});
