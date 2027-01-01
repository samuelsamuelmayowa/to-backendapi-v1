"use strict";

const { MongoClient } = require("mongoose").mongo;
const { reconcile } = require("../services/insightsWorker");
const { enabled, localFixtureConnection } = require("../services/insightsEligibility");

function fixtureConnection() {
  // Use a separate variable and accept only a loopback fixture database.
  const value = localFixtureConnection();
  if (!enabled("LEARNING_ML_FIXTURES") || !value) {
    throw Error("Isolated fixture connection required");
  }
  return value;
}

async function main() {
  const dataset = process.argv.includes("--dataset");
  if (dataset && process.stdout.isTTY) throw Error("Use the model runner for dataset handoff");
  const watch = process.argv.includes("--watch");
  const client = new MongoClient(fixtureConnection(), { serverSelectionTimeoutMS: 4000 });
  try {
    if (process.argv.includes("--ping")) {
      await client.db().command({ ping: 1 });
      return;
    }
    let failures = 0;
    while (true) {
      try {
        const result = await reconcile(client.db(), { dataset });
        if (result === null && !watch) throw Error("Worker already running");
        if (result !== null) process.stdout.write(`${JSON.stringify(result)}\n`);
        failures = 0;
      } catch {
        failures++;
        if (!watch || failures >= 5) throw Error("Reconciliation unavailable");
      }
      if (!watch) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(30000, 2000 * 2 ** failures)));
    }
  } finally {
    await client.close();
  }
}

if (require.main === module) main().catch(() => {
  process.stderr.write("Fixture reconciliation unavailable.\n");
  process.exitCode = 1;
});
module.exports = { fixtureConnection };
