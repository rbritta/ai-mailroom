# Contributing to ai-mailroom

Thanks for helping. Bug reports, fixes and ideas are all welcome. For a large change (a new source, a change to the store), open an issue first so we can agree on the shape before you write the code; the [roadmap](TODO.md) lists what is already planned.

## Set up

You need Node 22.13 or newer. There is nothing to install.

```sh
git clone https://github.com/rbritta/ai-mailroom.git
cd ai-mailroom
```

## Run the tests

```sh
npm test                # everything, offline
npm run test:coverage   # the same, with a coverage summary of src/ and bin/
npm run lint            # ESLint, fetched by npx
npm run test:types      # index.d.ts against the README's examples, TypeScript fetched by npx
npm run check:public    # English only, no personal data, in files, paths and commit messages
```

The tests use the memory source, a fake Microsoft Graph, a fake Gmail and SQLite in memory or in temp folders: they never touch a real mailbox and never call a model. Keep it that way: a new source gets a fake of its server in the test, not a live account. A private list of words the guard must also refuse can go in `.local/private-words.txt` (ignored by git). The guard keeps the Portuguese words it refuses as hashes, so it holds none itself; if it flags an English word by mistake, take that word's hash (`wordHash` in `scripts/check-public.mjs`) out of its list.

A change to the triage prompt makes the eval's recordings stale (`node eval/run.js --check` says so): record them again with `eval/record.js`, which needs a model, and update the table in the README.

## Commits

One change per commit, with a message that says in plain English what changed and why it matters, in one short line (more below it when needed). A release commit starts with the version, as in `0.2.0: ...`.

## Pull requests

A pull request needs:

- tests for the new behavior, and, for a bug fix, a test that fails without the fix;
- `npm test`, `npm run lint`, `npm run test:types` and `npm run check:public` passing;
- a line in `CHANGELOG.md` under `Unreleased`;
- the README and `AGENTS.md` updated when the API, an option or the behavior changes;
- no runtime dependency, and only made-up names and addresses in examples and tests.

[AGENTS.md](AGENTS.md) lists the invariants the code keeps (unwanted email is never stored, the cursor never skips email the triage failed to sort, a tick never waits for a handler); they apply to people too.

## Releases

For maintainers: move the `Unreleased` notes into a new dated section of `CHANGELOG.md`, bump `version` in `package.json`, commit, then tag `vX.Y.Z` and push the tag. `release.yml` runs the tests and the guard, packs the tarball, signs a build provenance attestation for it (`gh attestation verify`), and creates the GitHub Release with that section as its notes and the tarball attached. It publishes to npm, by trusted publishing, only when the repository variable `NPM_PUBLISH` is `true`.
