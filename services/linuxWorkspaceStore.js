'use strict';

function createMongoWorkspaceStore({ Model = require('../model/LinuxWorkspace') } = {}) {
  return {
    async open(ownerId, stateJson) {
      try {
        return await Model.findOneAndUpdate({ _id: ownerId }, { $setOnInsert: { schemaVersion: 1, stateJson, revision: 0, recentRequests: [] } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
      } catch (error) {
        // Two first-time requests can race on Mongo's existing unique _id index.
        if (error.code === 11000) return Model.findById(ownerId).lean();
        throw error;
      }
    },
    read: ownerId => Model.findById(ownerId).lean(),
    async compareAndSave(ownerId, revision, stateJson, recentRequests) {
      const result = await Model.updateOne({ _id: ownerId, revision }, { $set: { stateJson, recentRequests }, $inc: { revision: 1 } });
      return result.modifiedCount === 1;
    }
  };
}
module.exports = { createMongoWorkspaceStore };
