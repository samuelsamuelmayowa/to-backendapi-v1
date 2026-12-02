'use strict';
const http = require('node:http');
const { StringDecoder } = require('node:string_decoder');

function createDocker({ socketPath = '/var/run/docker.sock' } = {}) {
  function request(method, path, body) {
    return new Promise((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ socketPath, path: `/v1.45${path}`, method, headers: encoded ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) } : {} }, res => {
        let size = 0; const chunks = [];
        res.on('data', chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) res.destroy(new Error('Docker response too large.')); else chunks.push(chunk); });
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data; try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
          if (res.statusCode >= 400) reject(Object.assign(new Error(data.message || 'Sandbox operation failed.'), { statusCode: res.statusCode }));
          else resolve(data);
        });
      });
      req.setTimeout(20000, () => req.destroy(new Error('Docker request timed out.')));
      req.on('error', reject); req.end(encoded);
    });
  }
  function attach(execId) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: true });
      const req = http.request({ socketPath, path: `/v1.45/exec/${execId}/start`, method: 'POST', headers: { Connection: 'Upgrade', Upgrade: 'tcp', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
      req.on('upgrade', (res, socket, head) => { socket.setTimeout(0); socket.pause(); if (head.length) socket.unshift(head); resolve(socket); });
      req.on('response', res => { res.resume(); reject(new Error('Docker did not upgrade the terminal connection.')); });
      req.on('error', reject); req.setTimeout(15000, () => req.destroy(new Error('Terminal connection timed out.'))); req.end(body);
    });
  }
  async function capture(container, command) {
    const exec = await request('POST', `/containers/${container}/exec`, { AttachStdout: true, AttachStderr: true, Tty: true, User: '1000:1000', Cmd: command });
    const socket = await attach(exec.Id);
    return new Promise((resolve, reject) => {
      const decoder = new StringDecoder('utf8'); let output = '', size = 0;
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('File inspection timed out.')); }, 10000);
      socket.on('data', chunk => { size += chunk.length; if (size > 512000) { socket.destroy(); reject(new Error('File response too large.')); } else output += decoder.write(chunk); });
      socket.on('error', error => { clearTimeout(timer); reject(error); });
      socket.on('end', () => { clearTimeout(timer); resolve(output + decoder.end()); });
      socket.resume();
    });
  }
  return { request, attach, capture };
}
module.exports = { createDocker };
