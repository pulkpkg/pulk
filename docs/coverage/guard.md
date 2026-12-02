# Coverage resource guard

Coverage runs can use a lot of RAM. Pulk checks host memory before a run starts and every 10 seconds while it runs.

## How the guard works

- The guard checks host memory pressure and free RAM.
- Critical pressure, less than 4 GiB free RAM, or bad sensor data stops the run.
- High swap use adds context, but swap alone does not stop a run.
- The monitor runs only for `coverage` jobs and stops when the job ends.
- When a check fails, the monitor sends `SIGTERM` to the coverage job.
- The native runner catches `SIGINT` and `SIGTERM`, stops child groups, and sends `SIGKILL` after 1 second if needed.

## Recover from a stop

Wait for host RAM to calm down before you retry. Do not start a new full run right away.

1. Make sure old build or test tasks are gone.
2. Check host memory pressure and free RAM.
3. Resume the same input set so valid saved checkpoints reuse work.
4. Lower parallel jobs if the tool has a job flag.
5. Keep the guard on. Never turn it off or delete a valid checkpoint.

Lower job counts do not guarantee safety. If the guard stops a retry, wait for a calmer host window.

## Code and tests

- Guard code: `.pulk/scripts/process/job/heavy/admission.mts`
- Native runner: `.pulk/scripts/cover/native-lanes.mts`
- Tests: `test/.pulk/scripts/process/job/heavy/admission.test.mts`
