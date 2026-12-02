# npm login

Run `pulk login npm` to sign in to npm from a terminal or an agent shell.

In a JavaScript repo, `pulk login` picks `npm` for you. In a repo with both JavaScript and Rust, pass `pulk login npm`.

```sh
pulk login npm
```

Add `--npm` to force `npm` instead of `pnpm`.

```sh
pulk login npm --npm
```

## How it works

`pulk login npm` runs `.pulk/scripts/npm/auth/run.mts login`. It opens a browser tab for two-step sign in and waits until you approve. It saves the token for both `pnpm` and `npm`.

Do not pass `--otp` on the command line. Do not paste tokens into files or shell commands.
