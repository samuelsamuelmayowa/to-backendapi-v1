'use strict';
const mongoose = require('mongoose');

// A new, separate collection. Account documents and existing course data are untouched.
// JSON text preserves Linux filenames containing dots without treating them as DB paths.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  schemaVersion: { type: Number, default: 1, required: true },
  stateJson: { type: String, required: true },
  revision: { type: Number, default: 0, required: true },
  recentRequests: { type: [{ _id: false, id: String, responseJson: String }], default: [] }
}, { collection: 'linux_workspaces', timestamps: true, bufferCommands: false });

module.exports = mongoose.models.LinuxWorkspace || mongoose.model('LinuxWorkspace', schema);
