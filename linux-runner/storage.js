'use strict';
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const execute = promisify(execFile);

function quotaCommands(mountpoint, project, megabytes) {
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(mountpoint) || !Number.isInteger(project) || project < 10000 || !Number.isInteger(megabytes) || megabytes < 64 || megabytes > 4096) throw new Error('Invalid home storage configuration.');
  return ['-x', '-c', `project -s -p ${mountpoint} ${project}`, '-c', `limit -p bsoft=${megabytes}m bhard=${megabytes}m isoft=20000 ihard=20000 ${project}`, '-c', `quota -p ${project}`, mountpoint];
}
function createHomeStorage({ docker, env = process.env, execFileImpl = execute, filesystem = fs } = {}) {
  const development = env.NODE_ENV !== 'production' && env.LINUX_ALLOW_UNQUOTED_DEV === 'true';
  const maxHomes = Number(env.LINUX_MAX_HOMES || 100);
  const megabytes = Number(env.LINUX_HOME_MB || 512);
  if (!Number.isInteger(maxHomes) || maxHomes < 1 || maxHomes > 10000 || !Number.isInteger(megabytes) || megabytes < 64 || megabytes > 4096) throw new Error('Invalid saved home capacity settings.');
  if (!development && !env.LINUX_STORAGE_MOUNT) throw new Error('Configure an XFS project-quota storage mount before enabling the Linux runner.');
  return async function prepareHome(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid workspace.');
    const name = `to-linux-home-${id}`;
    const response = await docker.request('GET', `/volumes?filters=${encodeURIComponent(JSON.stringify({ label: ['to.linux.home=true'] }))}`);
    const volumes = response.Volumes || [];
    let volume = volumes.find(item => item.Name === name);
    if (!volume) {
      if (volumes.length >= maxHomes) throw Object.assign(new Error('Saved home capacity reached.'), { statusCode: 429 });
      const used = new Set(volumes.map(item => Number(item.Labels?.['to.linux.project'])));
      let project = 10000; while (used.has(project)) project++;
      volume = await docker.request('POST', '/volumes/create', { Name: name, Driver: 'local', Labels: { 'to.linux.home': 'true', 'to.linux.project': String(project) } });
    }
    if (development) return;
    const actual = await filesystem.realpath(volume.Mountpoint);
    const mount = await filesystem.realpath(env.LINUX_STORAGE_MOUNT);
    const relative = path.relative(mount, actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Home volume is outside the quota filesystem.');
    const stat = await filesystem.statfs(actual);
    if (Number(stat.type) !== 0x58465342) throw new Error('Home volumes must be stored on XFS with project quotas enabled.');
    const state = await execFileImpl('/usr/sbin/xfs_quota', ['-x', '-c', 'state -p', mount], { timeout: 15000, maxBuffer: 32768, windowsHide: true });
    if (!/Accounting:\s+ON/.test(state.stdout) || !/Enforcement:\s+ON/.test(state.stdout)) throw new Error('XFS project quota accounting and enforcement must both be enabled.');
    const project = Number(volume.Labels?.['to.linux.project']);
    const commands = quotaCommands(actual, project, megabytes);
    commands[commands.length - 1] = mount;
    // This is host administration with fixed arguments, never a learner command.
    const result = await execFileImpl('/usr/sbin/xfs_quota', commands, { timeout: 15000, maxBuffer: 32768, windowsHide: true });
    if (result.stderr?.trim()) throw new Error('The saved home disk quota could not be verified.');
  };
}
module.exports = { createHomeStorage, quotaCommands };
