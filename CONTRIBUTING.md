# Working on Sky Dive

Follow [Vincent Driessen’s Gitflow model](https://nvie.com/posts/a-successful-git-branching-model/). The default branch, `master`, holds releases. Start new work from `develop`.

| Work | Branch from | Merge back into |
| --- | --- | --- |
| `feature/<topic>` | `develop` | `develop` |
| `release/<version>` | `develop` | `master` and `develop` |
| `hotfix/<version>` | `master` | `master` and `develop` or the active release |

Use merge commits to preserve each branch’s history. Update both npm version fields for a release. Tag the release commit on `master` with `v` and the version number.

## Set up a clone

Follow the [build instructions](README.md#quick-start). Install [Gitleaks](https://github.com/gitleaks/gitleaks) and enable this repository’s hook. Configure a public alias and your [GitHub no-reply address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) before committing.

```sh
git config core.hooksPath .githooks
git switch develop
git switch -c feature/my-change
```

## Check a change

```sh
npm ci
npm run typecheck
npm test
npm run build
native/build/sky-dive-helper --selftest
```

The tests use simulated inputs. For changes to Mac controls, use a test window with fictional data. Check voice, typing, cancellation and missing-model behavior before release.

## Check a release

1. Review the staged file list and diff. Check assets, examples and test fixtures for identifying details. Keep recordings, model files, credentials, signing keys, logs and databases outside Git.
2. Run `gitleaks git --redact --log-opts="--all -m" .`. Review author, committer and tagger details. Check every outgoing commit, including files deleted later.
3. Build the tag from a clean clone with `npm ci` and `npm run app`. Verify the app version and run the checks above.
4. Publish only the intended branches and tag. Verify the release from a fresh GitHub clone.

The local pre-push hook checks file names, commit email addresses and secrets. Git does not enable project hooks automatically when you clone. Automated scans can miss personal information. Review the files yourself before publishing.
