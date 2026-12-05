# Online Linux terminal setup

The Linux Lab uses the real Ubuntu terminal when the backend runner variables in
`backend.env.example` are configured. Otherwise it retains the saved simulator.
Real Bash accepts commands and scripts without a simulator whitelist. Programs
must be installed in the workspace image and obey sandbox permissions.
Simulator files and runner home files are separate; switching modes does not migrate them.
The normal API start does not start the runner. Deploy the dedicated runner and
configure its HTTPS URL and secrets using the steps below to enable the live terminal.

## Architecture

Browser → existing authenticated Render API → separate Linux sandbox runner.
The browser receives a 30-second, single-use WebSocket ticket. It connects directly
to the runner over WSS; it never receives the runner API secret or Docker access.
This also avoids relying on WebSocket support in the frontend's Vercel API proxy.

Each verified student database ID maps through an HMAC to one private workspace.
The browser cannot select another student's workspace. A Docker named volume holds
`/home/student`; stopping, disconnecting, and restarting keep that volume. Deleting
the volume or losing the host disk loses the files, so backups are required.
Keep `LINUX_WORKSPACE_SECRET` stable and backed up separately from the data.

Only the home folder is durable. The root filesystem is read-only, `/tmp` is
temporary, and processes stop after 20 minutes without terminal input. An open
terminal connection lasts at most 15 minutes, after which reconnecting requires
the existing student login. tmux preserves the shell during short reconnects while
the container is running. Stopping a workspace terminates its processes. One
terminal tab per student is supported; a second tab replaces the first.

## Supported learning scope

Real Ubuntu Bash, navigation, directories, file creation, nano, text processing,
pipes/redirection, permissions on owned files, archives, user processes and scripts.
Tools are preinstalled. Each student runs as UID 1000 without sudo or capabilities.
There is no internet access, SSH, cron daemon, nginx or systemd. The workbook's
account administration, real service-management and scheduled-job labs still need
dedicated VMs. The interface states these limits rather than simulating success.

## Prepare a dedicated host (review before executing)

1. Provision a separate Linux host with Docker Engine (API 1.45 or newer), Node.js
   22+, gVisor's `runsc` runtime, `xfsprogs`, and an HTTPS reverse proxy such as Caddy.
   Do not colocate the runner with account databases, production API processes, or
   other sensitive workloads. Keep the host and sandbox runtime patched.
2. Use persistent XFS storage for Docker's data root, mounted with `prjquota`.
   `LINUX_STORAGE_MOUNT` must name that mount. The runner verifies quota accounting
   and enforcement and assigns a separate 512 MB hard project quota and a 20,000
   inode limit to each home. Reserve project IDs 10000–20000 for this runner.
   Provision this filesystem as an infrastructure operation; never reformat an
   existing application disk as part of installing this feature.
3. Register `runsc` in Docker according to the official gVisor instructions. Keep
   the normal Docker seccomp profile enabled. Production refuses a `runc` fallback.
   No privileged student containers, host bind mounts or published student ports
   are used. Resource limits are 512 MB RAM, 0.5 CPU, 96 processes, 64 MB `/tmp`.
4. Place the reviewed backend checkout at `/opt/to-backendapi-v1` and install its
   pinned dependencies with `npm ci --omit=dev --ignore-scripts`. Build the workspace
   image locally on this host:

   ```sh
   docker build -f linux-runner/Dockerfile.workspace -t to-linux-workspace:local linux-runner
   ```

5. Fill in a private copy of `runner.env.example` at `/etc/to-linux-runner.env`.
   Generate three different random secrets (runner API, ticket signing, and backend
   workspace mapping). For example, `openssl rand -hex 32` produces one key. Set
   restrictive file permissions; never commit real keys. Set exact frontend origins.
6. Review the example systemd service and Caddy configuration. The runner uses host
   root for XFS quotas and the Docker socket; students never get access to either.
   Bind the Node service only to loopback, terminate HTTPS in Caddy, and expose only
   the approved HTTPS/administration ports. Do not expose the Docker socket over TCP.
   Do not log `/terminal` query strings, because they contain short-lived tickets.
7. After host verification and deployment approval, configure the three values from
   `backend.env.example` on Render and deploy the reviewed API/frontend changes.
   The frontend uses the existing cookie-authenticated API configuration. There is
   no student-side runner URL or secret to configure. Until the backend settings
   exist, the page displays a setup notice and disables Connect.

Use a single runner process per Docker daemon so provisioning/project-ID allocation
is serialized. Default capacity is 10 running workspaces and 100 saved homes.
Capacity settings must be positive integers. Size the host disk for saved homes,
images, logs and backups; monitor disk usage and runtime failures. Named volumes are
not deleted automatically. Inactive students' data requires a separate retention
policy and an approved administrative deletion procedure.

## Verification before allowing students

- Sign in as student A, create `~/practice/hello.txt`, edit it with nano, stop the
  session, reconnect, and confirm its contents. Repeat after restarting the runner.
- Sign in as student B and prove student A's home cannot be selected or read.
- Verify the Docker container uses `runsc`, UID 1000, no network, no capabilities,
  read-only root, and the configured memory/PID/CPU limits.
- Confirm the home quota rejects a write beyond its limit and that other homes
  remain writable. Confirm the filesystem is persistent and backups can restore it.
- Check Ctrl+C, Tab completion, terminal resize, nano save/exit, and file refresh on
  desktop and mobile. Refresh the file browser after modifying files in the shell.
- Confirm expired/replayed tickets and unapproved WebSocket origins are rejected.
  Stop/idle expiry must preserve home files and terminate processes.

Automated route/protocol tests use an injected Docker adapter and do not prove
host/container isolation. A real-shell smoke test cannot run on the current Windows
workspace because Docker is not installed. These host checks remain required.
Run `npm run test:linux-lab` for the route, ticket, persistence and quota tests.
Run `npm run check:backend` for syntax validation without starting external services.

## Local development only

With Docker installed, an operator may explicitly choose `NODE_ENV=development`,
`LINUX_SANDBOX_RUNTIME=runc`, `LINUX_ALLOW_RUNC_DEV=true`, and
`LINUX_ALLOW_UNQUOTED_DEV=true` for a disposable local development machine. These
fallbacks are rejected in production. Never use them for an internet-facing lab.

## References

- [Render filesystem persistence](https://render.com/docs/disks)
- [Docker resource and runtime options](https://docs.docker.com/engine/containers/run/)
- [gVisor installation](https://gvisor.dev/docs/user_guide/install/)
- [xterm.js](https://xtermjs.org/docs/)

## GO54 C2 pilot deployment (December 2026)

- Public endpoint: `https://linux-lab.to-analytics.com`; private runner port is
  `127.0.0.1:8090`, reverse proxied by Caddy. SSH/HTTP/HTTPS are allowed by UFW.
- Node.js 22, Docker and official gVisor `runsc` are installed. The Docker local
  log driver uses two rotated files for compatibility with current Docker releases.
- Existing Ubuntu ext4 partitions are preserved. A new preallocated 12 GiB XFS
  image at `/var/lib/to-linux-storage.img` is mounted persistently at
  `/srv/to-linux-storage` with project quotas. Docker storage is under that mount.
  Docker and runner systemd units require the mount before starting.
- Pilot settings: two active workspaces, ten saved homes, 512 MiB home quota,
  512 MiB RAM per workspace, ten-minute idle shutdown. Size limits are ceilings,
  not a guarantee of smooth performance at every workload.
- Real-host checks passed for gVisor/non-root/read-only-root/network restrictions,
  separate homes, disk quota enforcement, saved files after stop/start, and Bash
  execution through authenticated WebSockets over both localhost and public TLS.
  Deployment-test workspaces were removed after testing.
- Server secrets are under `/etc/to-linux-runner.env` (mode 600). The three Render
  settings are in `/root/to-linux-backend.env` (mode 600); no real values belong
  in this repository. Render must import these settings and deploy before the app
  changes from the simulator to real shell mode. Existing simulator files do not
  migrate into shell homes automatically.
- These are command-practice sandboxes. They do not enable sudo, internet,
  systemd or cron inside student workspaces. The full course VM labs still need
  a separate full-system environment.

`deployment/bootstrap-host.sh` and `deployment/configure-host.sh` record the
reviewed one-time host preparation for this pilot. Review before reusing on any
other host. `deployment/smoke.cjs` runs with the runner directory as the working
directory; set `RUNNER_SMOKE_URL=https://linux-lab.to-analytics.com` to check TLS.
Scheduled off-host backups and a full host-reboot recovery drill remain to be
arranged before relying on the pilot for irreplaceable student work.
