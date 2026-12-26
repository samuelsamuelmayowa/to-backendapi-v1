"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Types } = require("mongoose");
const User = require("../model/user");
const StudentMessage = require("../model/StudentMessage");
const StudentGroupMessage = require("../model/StudentGroupMessage");
const StudentChatDevice = require("../model/StudentChatDevice");
const push = require("../services/studentChatPush");
const database = require("../services/database");

test("private chat scopes history to its participants and group chat is shared by signed-in students", async (t) => {
  const me = new Types.ObjectId();
  const peer = new Types.ObjectId();
  const email = "student@example.test";
  const peerEmail = "classmate@example.test";
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "student-chat-test-secret";
  t.after(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });
  const session = jwt.sign({ email, userId: String(me), purpose: "sign-in" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const peerSession = jwt.sign({ email: peerEmail, userId: String(peer), purpose: "sign-in" }, process.env.JWT_SECRET);
  const otherToken = jwt.sign({ email, userId: String(me) }, process.env.JWT_SECRET);

  t.mock.method(database, "requireDatabase", (req, res, next) => next());
  t.mock.method(push, "queueChatPush", () => {});
  t.mock.method(User, "findOne", (filter) => {
    if (filter._id === String(peer)) {
      assert.equal(filter.email, peerEmail);
      return { select: () => ({ lean: async () => ({ _id: peer, name: "Classmate" }) }) };
    }
    assert.deepEqual(filter, { _id: String(me), email });
    return { select: () => ({ lean: async () => ({ _id: me, name: "Student" }) }) };
  });
  t.mock.method(User, "findById", () => ({
    select: () => ({ lean: async () => ({ _id: peer, name: "Classmate", email: "private@example.test" }) }),
  }));
  const row = { _id: new Types.ObjectId(), sender: peer, text: "Hello", sentAt: new Date() };
  t.mock.method(StudentMessage, "find", (filter) => {
    assert.deepEqual(filter, { $or: [{ sender: me, recipient: peer }, { sender: peer, recipient: me }] });
    return { sort: () => ({ limit: () => ({ lean: async () => [row] }) }) };
  });
  t.mock.method(User, "exists", async () => true);
  t.mock.method(StudentMessage, "init", async () => {});
  let sent;
  t.mock.method(StudentMessage, "findOneAndUpdate", (key, update) => ({
    lean: async () => {
      const inserted = !sent;
      sent ??= { _id: new Types.ObjectId(), sentAt: new Date(), ...key, ...update.$setOnInsert };
      return { value: sent, lastErrorObject: inserted ? { upserted: sent._id } : {} };
    },
  }));

  const app = express();
  app.use(express.json());
  app.use("/student-chat", require("../routes/studentChat"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/student-chat/threads/${peer}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${otherToken}` } })).status, 401);
  assert.equal(StudentMessage.find.mock.callCount(), 0);

  const response = await fetch(url + `?sender=${new Types.ObjectId()}`, { headers: { Authorization: `Bearer ${session}` } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), {
    peer: { id: String(peer), name: "Classmate" },
    canSend: true,
    messages: [{ id: String(row._id), mine: false, text: "Hello", sentAt: row.sentAt.toISOString() }],
    next: null,
  });

  const send = (text) => fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text, clientId: "test-message-1", sender: String(peer) }),
  });
  assert.equal((await send("   ")).status, 400);
  const first = await send("Thanks");
  assert.equal(first.status, 200);
  assert.ok(sent.sender.equals(me));
  assert.ok(sent.recipient.equals(peer));
  const retry = await send("Thanks");
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal((await send("Different text")).status, 409);

  const groupUrl = new URL("../group", url);
  assert.equal((await fetch(groupUrl)).status, 401);
  assert.equal((await fetch(groupUrl, { method: "POST" })).status, 401);
  t.mock.method(StudentGroupMessage, "init", async () => {});
  let groupRow;
  t.mock.method(StudentGroupMessage, "findOneAndUpdate", (key, update) => ({
    lean: async () => {
      assert.deepEqual(key, { sender: me, clientId: "group-test-1" });
      assert.deepEqual(update.$setOnInsert, { text: "Hello everyone" });
      const inserted = !groupRow;
      groupRow ??= { _id: new Types.ObjectId(), sentAt: new Date(), ...key, ...update.$setOnInsert };
      return { value: groupRow, lastErrorObject: inserted ? { upserted: groupRow._id } : {} };
    },
  }));
  const postGroup = () => fetch(groupUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Hello everyone", clientId: "group-test-1", sender: String(peer) }),
  });
  const groupPost = await postGroup();
  assert.equal(groupPost.status, 200);
  const groupMessage = (await groupPost.json()).message;
  assert.equal(groupMessage.mine, true);
  assert.equal(groupMessage.senderName, "Student");
  assert.deepEqual(await (await postGroup()).json(), { message: groupMessage });

  t.mock.method(StudentGroupMessage, "find", (filter) => {
    assert.deepEqual(filter, {});
    return { sort: () => ({ limit: () => ({ lean: async () => [groupRow] }) }) };
  });
  t.mock.method(User, "find", (filter) => {
    assert.deepEqual(filter, { _id: { $in: [me] } });
    return { select: () => ({ lean: async () => [{ _id: me, name: "Student", email }] }) };
  });
  const groupRead = await fetch(groupUrl, { headers: { Authorization: `Bearer ${peerSession}` } });
  assert.equal(groupRead.status, 200);
  assert.deepEqual(await groupRead.json(), {
    canSend: true,
    messages: [{ ...groupMessage, mine: false }],
    next: null,
  });
  assert.equal(StudentMessage.find.mock.callCount(), 1);
  assert.deepEqual(push.queueChatPush.mock.calls.map(call => call.arguments), [[me, peer], [me]]);

  t.mock.method(StudentChatDevice, "init", async () => {});
  t.mock.method(StudentChatDevice, "updateOne", async (filter, update) => {
    assert.deepEqual(filter, { token: "ExpoPushToken[test-iphone]" });
    assert.ok(update.$set.studentId.equals(me));
    assert.equal(update.$set.group, false);
    assert.ok(update.$set.expiresAt > new Date());
  });
  t.mock.method(StudentChatDevice, "deleteOne", async (filter) => {
    assert.deepEqual(filter, { token: "ExpoPushToken[test-iphone]", studentId: me });
  });
  const deviceUrl = new URL("../push-device", url);
  const deviceRequest = (method) => fetch(deviceUrl, {
    method,
    headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ExpoPushToken[test-iphone]", group: false, studentId: String(peer) }),
  });
  assert.equal((await fetch(deviceUrl, { method: "PUT" })).status, 401);
  const registration = await deviceRequest("PUT");
  assert.equal(registration.status, 200);
  assert.deepEqual(await registration.json(), { studentId: String(me) });
  assert.equal((await deviceRequest("DELETE")).status, 200);
});

test("push delivery selects the recipient or opted-in group devices and omits message text", async (t) => {
  const sender = new Types.ObjectId();
  const recipient = new Types.ObjectId();
  const device = { token: "ExpoPushToken[test-iphone]", studentId: recipient };
  const filters = [];
  t.mock.method(StudentChatDevice, "find", (filter) => {
    filters.push(filter);
    return { select: () => ({ lean: () => ({ cursor: async function* () { yield device; } }) }) };
  });
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payloads.push(JSON.parse(options.body)[0]);
    return { ok: true, json: async () => ({ data: [{ status: "ok" }] }) };
  });

  await push.queueChatPush(sender, recipient);
  await push.queueChatPush(sender);

  assert.deepEqual(filters.map(({ expiresAt, ...filter }) => {
    assert.ok(expiresAt.$gt instanceof Date);
    return filter;
  }), [{ studentId: recipient }, { studentId: { $ne: sender }, group: true }]);
  assert.deepEqual(payloads.map(({ body, data }) => [body, data]), [
    ["New private message", { kind: "student-chat", peerId: String(sender), studentId: String(recipient) }],
    ["New student group message", { kind: "student-chat", peerId: "group", studentId: String(recipient) }],
  ]);
});
