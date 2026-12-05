#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends docker.io caddy xfsprogs ca-certificates curl gnupg xz-utils
# Install gVisor from its signed official repository.
curl -fsSL https://gvisor.dev/archive.key | gpg --batch --yes --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
printf 'deb [arch=amd64 signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main\n' > /etc/apt/sources.list.d/gvisor.list
apt-get update -qq
apt-get install -y runsc
# Verify the official Node.js archive before installing it under /opt.
node_version=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | awk '/linux-x64.tar.xz$/ { sub(/^node-/, "", $2); sub(/-linux-x64.tar.xz$/, "", $2); print $2; exit }')
[[ "$node_version" =~ ^v22\.[0-9]+\.[0-9]+$ ]]
node_archive="node-${node_version}-linux-x64.tar.xz"
node_stage=$(mktemp -d /var/tmp/to-linux-node.XXXXXX)
curl -fsSL "https://nodejs.org/dist/${node_version}/${node_archive}" -o "$node_stage/$node_archive"
curl -fsSL "https://nodejs.org/dist/${node_version}/SHASUMS256.txt" -o "$node_stage/SHASUMS256.txt"
(cd "$node_stage" && grep " ${node_archive}$" SHASUMS256.txt | sha256sum -c -)
if [ ! -d "/opt/node-${node_version}-linux-x64" ]; then tar -xJf "$node_stage/$node_archive" -C /opt; fi
ln -sfn "/opt/node-${node_version}-linux-x64/bin/node" /usr/local/bin/node
ln -sfn "/opt/node-${node_version}-linux-x64/bin/npm" /usr/local/bin/npm
# Create only a NEW storage image; never format the VM's existing partitions.
image=/var/lib/to-linux-storage.img
mountpoint=/srv/to-linux-storage
if [ ! -e "$image" ]; then
  available=$(df --output=avail -B1 /var/lib | tail -1)
  [ "$available" -gt 20000000000 ]
  fallocate -l 12G "$image"
  chmod 600 "$image"
  mkfs.xfs "$image"
fi
[ -f "$image" ] && [ ! -L "$image" ]
[ "$(blkid -p -s TYPE -o value "$image")" = xfs ]
mkdir -p "$mountpoint"
if ! grep -Fq "$image $mountpoint " /etc/fstab; then
  printf '%s %s xfs loop,prjquota,nosuid,nodev 0 0\n' "$image" "$mountpoint" >> /etc/fstab
fi
systemctl daemon-reload
mountpoint -q "$mountpoint" || mount "$mountpoint"
xfs_quota -x -c 'state -p' "$mountpoint"
# This is a new host; refuse to replace an existing Docker installation's data.
[ ! -d /var/lib/docker/containers ] || [ -z "$(find /var/lib/docker/containers -mindepth 1 -maxdepth 1 -print -quit)" ]
systemctl stop docker.service docker.socket
mkdir -p /etc/docker
python3 - <<'PY'
import json,pathlib
p=pathlib.Path('/etc/docker/daemon.json')
c=json.loads(p.read_text()) if p.exists() else {}
if c.get('data-root') not in [None, '/srv/to-linux-storage/docker']:
 raise SystemExit('Existing Docker storage configuration requires review.')
c['data-root']='/srv/to-linux-storage/docker'
c.setdefault('runtimes',{})['runsc']={'path':'/usr/bin/runsc'}
c['log-driver']='local'
c['log-opts']={'max-size':'5m','max-file':'2'}
p.write_text(json.dumps(c,indent=2)+'\n')
PY
mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nRequiresMountsFor=/srv/to-linux-storage\n' > /etc/systemd/system/docker.service.d/linux-lab-storage.conf
systemctl daemon-reload
systemctl enable --now docker
systemctl disable --now caddy
node --version
runsc --version
docker info --format '{{json .Runtimes}}'
findmnt "$mountpoint"
