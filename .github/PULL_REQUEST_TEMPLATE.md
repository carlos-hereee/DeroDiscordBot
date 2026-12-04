## What this changes
<!-- One or two sentences on what a server member or owner now sees or can do. -->

## Why
<!-- The problem or ledger item. Cite a ledger item with its month, for example 2026-12 item 12. -->
Ledger item:
Plan:

## Kind of PR
- [ ] Work into `staging`
- [ ] Release (first Monday)
- [ ] Hotfix (names the `[P0 Critical]` item):
- [ ] Dependabot (the whole gate below passed on this branch)

## Local gate (this PC is the gate, CI is a second opinion)
- [ ] `npm run lint`: 0 errors
- [ ] `npx tsc --noEmit` passes
- [ ] `npx vitest related $FILES --run` passes (the diff against `origin/staging` plus the disk reading tests)
- [ ] `npm run test` passes (required for a release, a completed plan, or a change to config, setup files, shared test helpers, `package.json`, the lockfile or `tsconfig`)
- Checks not run, and why:

## Versioning
- [ ] Release: `package.json` version bumped and `CHANGELOG.md` entries added
- [ ] A proxy plugin's behavior changed: its client manifest `version` is bumped too
- [ ] Not applicable

## Platform to bot contract
<!-- One session across both repos. Name the server PR. -->
- [ ] Not touched
- [ ] New `/api` route: deploys to Railway before the server adds its first segment to `ROK_BOT_PATH_PREFIXES`
- [ ] Signing or canonical format changed: all three signing tests green, server side included
- [ ] Wire shape changed: both CLAUDE.md copies of the contract section updated
- Server PR:

## Code rules
- [ ] No new `any`, no `@ts-ignore`, every server answer and request body parsed rather than cast
- [ ] Member facing text comes from the copy packs, never inline
- [ ] `grep -rnP '\x{2014}|\x{2013}'` over the touched files returns nothing

## Security and economy
- [ ] No change to signing, guild scoping, permissions or wallets
- [ ] Changed. Explain what still enforces it:
- [ ] Chip and coin writes stay conditional writes, never a read then a write

## Public claims
- [ ] No announcement or command copy promises anything the bot does not do today

## Ledgers (same session as the change)
- [ ] `WIP.md` row added
- [ ] `FUTURE_PLANS.md` item status names the gate it is at
- [ ] `STATE.md` updated (only when live behavior changes, which means a release)
- [ ] `TECH_DEBT.md` entry removed (only when the fix landed)

## Release only
- [ ] Every plan carried is at the verified gate
- [ ] Deploys to Railway before any server release that depends on it
- [ ] Dero's feature announcement drafted for Discord (outcomes only)
