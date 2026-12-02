'use strict';
const { createHash } = require('node:crypto');
const { createMongoWorkspaceStore } = require('./linuxWorkspaceStore');
const enginePromise = import('./linuxSimulator.mjs');
const MAX_STATE_BYTES = 800000, MAX_OUTPUT = 64000;
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const editorVersion = (state, path) => createHash('sha256').update(JSON.stringify(state.fs[path] || null)).digest('hex');
function commandValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\u0000\r\n]/.test(value)) fail('Enter one command, up to 2,048 characters.');
  if ((value.match(/\s+/g) || []).length > 128 || (value.match(/\//g) || []).length > 64) fail('This command is too complex for the learning simulator.');
  return value;
}
function requestIdValue(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(value)) fail('A valid command request ID is required.');
  return value;
}
function revisionValue(value) { if (!Number.isSafeInteger(value) || value < 0) fail('Reload your workspace before sending a command.'); }
function decode(document) {
  if (!document || document.schemaVersion !== 1) fail('Your saved workspace could not be loaded. Please try again; your files have not been reset.', 503);
  try { const state = JSON.parse(document.stateJson); if (!state.fs || !state.cwd || !state.users) throw new Error(); return state; }
  catch { fail('Your saved workspace could not be loaded. Your files have not been reset.', 503); }
}
const view = (state, revision) => ({ mode: 'simulator', persistentHome: true, cwd: state.cwd, revision });

function createLinuxWorkspaceService({ store = createMongoWorkspaceStore() } = {}) {
  async function documentFor(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId) fail('Sign in with your student account.', 401);
    const engine = await enginePromise;
    return await store.read(ownerId) || store.open(ownerId, JSON.stringify(engine.initialState()));
  }
  async function mutate(ownerId, requestId, revision, operation) {
    requestIdValue(requestId);
    revisionValue(revision);
    for (let attempt = 0; attempt < 4; attempt++) {
      const document = await documentFor(ownerId);
      const cached = document.recentRequests?.find(item => item.id === requestId);
      if (cached) return { ...JSON.parse(cached.responseJson), ...view(decode(document), document.revision) };
      if (document.revision !== revision) fail('Your workspace changed in another tab. Reload the workspace, check your directory, and try again.', 409);
      const state = decode(document);
      const { nextState, response } = await operation(state, await enginePromise);
      const stateJson = JSON.stringify(nextState);
      if (Buffer.byteLength(stateJson) > MAX_STATE_BYTES || Object.keys(nextState.fs).length > 1500) fail('Your simulator storage is full. Remove unneeded practice files before continuing.', 413);
      const result = { ...response, ...view(nextState, document.revision + 1), saved: true };
      const recent = [...(document.recentRequests || []), { id: requestId, responseJson: JSON.stringify(result) }].slice(-8);
      if (await store.compareAndSave(ownerId, document.revision, stateJson, recent)) return result;
    }
    fail('Another tab is updating your workspace. Please try this command again.', 409);
  }
  return {
    async open(ownerId) { const document = await documentFor(ownerId); return { ...view(decode(document), document.revision), saved: true, limits: { bytes: MAX_STATE_BYTES, files: 1500, fileCharacters: 100000 } }; },
    async command(ownerId, { command, requestId, revision }) {
      commandValue(command);
      return mutate(ownerId, requestId, revision, (state, engine) => {
        const editor = engine.openEditor(state, command);
        if (editor) return { nextState: state, response: editor.error ? { output: editor.error + '\n', error: true } : { output: 'Opened simulated file editor.\n', editor: { command, path: editor.path, text: editor.text, version: editorVersion(state, editor.path) } } };
        const result = engine.execute(state, command);
        const truncated = result.output.length > MAX_OUTPUT;
        return { nextState: result.state, response: { output: result.output.slice(0, MAX_OUTPUT) + (truncated ? '\n[Output shortened. Use head, tail or grep to narrow the result.]\n' : ''), error: !!result.error, clear: !!result.clear } };
      });
    },
    async saveEditor(ownerId, { command, text, version, requestId, revision }) {
      commandValue(command);
      if (typeof text !== 'string' || text.length > 100000) fail('Editor files are limited to 100,000 characters.');
      if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) fail('Reload this file before saving it.');
      return mutate(ownerId, requestId, revision, (state, engine) => {
        const editor = engine.openEditor(state, command);
        if (!editor || editor.error) fail(editor?.error || 'Open a file with nano before saving.');
        if (editorVersion(state, editor.path) !== version) fail('This file changed in another tab. Your unsaved text is still in the editor. Reopen the saved file before replacing it.', 409);
        const result = engine.saveEditor(state, { ...editor, text });
        return { nextState: result.state, response: { output: result.output, error: !!result.error } };
      });
    },
    async files(ownerId, target = '/home/student') {
      if (typeof target !== 'string' || !target || target.length > 2048 || /[\u0000\r\n]/.test(target)) fail('Invalid simulator file path.');
      const document = await documentFor(ownerId), state = decode(document);
      return { ...(await enginePromise).inspectPath(state, target), revision: document.revision };
    }
  };
}
module.exports = { createLinuxWorkspaceService };
