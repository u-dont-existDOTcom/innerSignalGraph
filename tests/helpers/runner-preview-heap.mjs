import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { getHeapSnapshot } from "node:v8";
import { runnerPeopleServer } from "./runner-people-server.mjs";

async function collectedArrayBufferBytes() {
  // Let the HTTP response and child IPC close callbacks settle before measuring live buffers.
  for (let round = 0; round < 3; round += 1) {
    await setImmediate();
    global.gc();
  }
  return process.memoryUsage().arrayBuffers;
}

const cleanup = [];
const server = await runnerPeopleServer({ after: (callback) => cleanup.push(callback) }, { labels: ["Invented client"] });
try {
  const listing = await (await server.request("/v1/runner/people")).json();
  const { caseId } = listing.people[1];
  const consent = await server.request("/v1/runner/consent", {
    caseId, part: "journal", action: "confirm", expected: null, words: 2
  });
  if (!consent.ok) throw new Error("The test client could not consent.");
  await consent.text();
  const before = await collectedArrayBufferBytes();
  await new Promise((resolve) => {
    process.once("message", resolve);
    process.send({ base: server.base, caseId, before });
  });
  process.send({ after: await collectedArrayBufferBytes() });
  await pipeline(getHeapSnapshot(), process.stdout);
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  process.disconnect();
}
