"use strict";

const { Schema, model } = require("mongoose");

const schema = new Schema({
  sender: { type: Schema.Types.ObjectId, required: true },
  recipient: { type: Schema.Types.ObjectId, required: true },
  text: { type: String, required: true, maxlength: 2000 },
  clientId: { type: String, required: true },
  sentAt: { type: Date, default: Date.now, required: true },
});

schema.index({ sender: 1, recipient: 1, _id: -1 });
schema.index({ recipient: 1, sender: 1, _id: -1 });
schema.index({ sender: 1, clientId: 1 }, { unique: true });

module.exports = model("StudentMessage", schema);
