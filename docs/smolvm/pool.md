# Local SmolVM workers for Pulk

Use a warm branch pool when Pulk runs many isolated agent jobs on one host. The pool keeps ready workers, so each job does not boot a new VM.

Pulk has no built-in SmolVM runner yet. This guide shows an opt-in local setup using SmolVM's API.

## Prepare a base VM

Create a base VM with the tools each job needs. Keep project checkouts and secrets out of this base.

```sh
node scripts/setup/smolvm-base.mts
```

Add `--allow-host` or `--allow-cidr` rules only when a job needs an internal service.

## Start a local API and pool

The API has no auth. Use a private Unix socket, not a network port. On macOS:

```sh
umask 077
mkdir -p "$HOME/Library/Caches/smolvm"
chmod 700 "$HOME/Library/Caches/smolvm"
SOCK="$HOME/Library/Caches/smolvm/pulk.sock"

smolvm serve start --listen "unix://$SOCK"
```

In another terminal, create a pool:

```sh
curl --unix-socket "$SOCK" http://localhost/api/v1/pools \
  -H 'content-type: application/json' \
  -d '{"name":"pulk-workers","source":"pulk-base","desiredReady":3,
       "freezeSource":true,"leaseTtlSecs":300}'
```

## Run one job

Lease a worker with a unique key. Clone or upload that job's checkout into the worker before starting the agent.

```sh
curl --unix-socket "$SOCK" http://localhost/api/v1/pools/pulk-workers/leases \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"job-123","waitSecs":15,
       "env":["PULK_JOB_ID=job-123"]}'
```

Run commands through the machine exec API, heartbeat long jobs, and complete the lease when done. Never put secrets in the base image.
