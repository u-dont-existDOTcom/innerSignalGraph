import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { getHeapSnapshot } from "node:v8";
import { runnerPeopleServer } from "./runner-people-server.mjs";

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
  await new Promise((resolve) => {
    process.once("message", resolve);
    process.send({ base: server.base, caseId });
  });
  await setImmediate();
  global.gc();
  await pipeline(getHeapSnapshot(), process.stdout);
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  process.disconnect();
}
