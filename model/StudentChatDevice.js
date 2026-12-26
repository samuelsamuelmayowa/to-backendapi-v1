"use strict";

const { Schema, model } = require("mongoose");

const schema = new Schema({
  token: { type: String, required: true, unique: true },
  studentId: { type: Schema.Types.ObjectId, required: true, index: true },
  group: { type: Boolean, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

schema.index({ group: 1, expiresAt: 1 });

module.exports = model("StudentChatDevice", schema);
