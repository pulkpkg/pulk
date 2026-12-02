/*
 * @file Canonical Pulk automation-bot git identity — the single pulk source
 *   of truth for the name + email that author automated commits and PRs: the
 *   weekly dependency update, the CI repair test-fix escalation, npm publishes,
 *   and signed release commits. Before this it was copy-pasted across
 *   pulk-registry's setup-git-signing action, publish-npm-packages.mts, and
 *   check-trusted-packages.mts — with THREE divergent values (two name
 *   spellings, three emails), so automated commits attributed to inconsistent
 *   identities. Import from here so every automation surface credits one account.
 *
 *   Pulk-tier (synced under .pulk/scripts/) so every repo's automation shares
 *   the same identity. Consumers that cannot import a .mts — a GitHub Actions
 *   YAML step, a shell script — read the same values with
 *   `node -p "require('./.pulk/scripts/constants/bot-identity.mjs').PULK_BOT.email"`
 *   or mirror them with a comment pointing back here. The .mts is the source.
 *
 *   The numeric-prefixed `users.noreply.github.com` email (the account's id +
 *   login) is what links a commit to the socket-bot GitHub account — its avatar
 *   and profile. A bare `socket-bot@users.noreply.github.com` does NOT link.
 */

export interface GitIdentity {
  readonly name: string
  readonly email: string
}

/**
 * The Pulk automation bot. Use for every automated git author / committer and
 * PR identity across the pulk.
 */
export const PULK_BOT: GitIdentity = {
  email: '94589996+socket-bot@users.noreply.github.com',
  name: 'Pulk Bot',
}

/**
 * `PULK_BOT` rendered as the `Name <email>` string git's `--author` flag and
 * a `Co-authored-by:` trailer expect.
 */
export const PULK_BOT_AUTHOR: string = `${PULK_BOT.name} <${PULK_BOT.email}>`
