# Cargo login

Run `pulk login cargo` to sign in to crates.io. It works in a terminal or an agent shell.

In a Rust repo, `pulk login` picks `cargo` for you. If a repo has both JavaScript and Rust, run `pulk login cargo`.

```sh
pulk login cargo
```

## How it works

`pulk login cargo` runs `.pulk/scripts/registry/cargo/auth.mts`. It opens the token page in a browser. Then it saves a short token in your OS keychain.

Do not paste tokens into files or shell commands. Use trusted publishing for CI releases.
