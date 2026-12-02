# Code design

- Use explicit state machines. Replace loose boolean flags with named states.
- Keep CLI tools under 16 flags. Use positional args, subcommands, or config files instead.
- Do not add a `--skip-*` or `--no-*` flag for every rule.
