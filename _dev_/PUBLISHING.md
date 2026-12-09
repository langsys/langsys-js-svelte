# Publishing langsys-js-svelte

Releases are CI-driven through npm **trusted publishing** (OIDC): there is no npm token in the
repo, in CI secrets or on a maintainer's machine. The release script prepares the version, the tag
and the GitHub release; the GitHub release starts the workflow that publishes to npm.

## Before a release

- You are on `main`, with the release's work merged and **not pushed**. The script amends the last
  commit with the version bump, so it refuses when there is nothing unpushed.
- `main` is up to date with `origin/main`. The script refuses when `origin/main` holds commits you
  do not have: its push is a force-push with lease, and after its own fetch the lease would accept
  overwriting them.
- `CHANGELOG.md` has a `## X.Y.Z - unreleased` section for the version. Preview the release body
  with `bash _dev_/publish.sh --notes X.Y.Z` (the version defaults to the unreleased section's).
- The GitHub CLI is installed and authenticated (`gh auth status`; see `GITHUB_CLI_SETUP.md`).

## Running it

```bash
npm run release        # runs ./_dev_/publish.sh
```

It takes no arguments. It asks for the version, suggesting the next patch, and then
`Ready to publish version X.Y.Z? (y/N)`.

## What it does

1. **Checks**: `gh` is installed and authenticated, the branch is `main`, `origin/main` has nothing
   you lack, and there is at least one unpushed commit.
2. **Refuses before changing anything** a version that is not `x.y.z` or `x.y.z-tag`, one that
   exists as a tag, a version with no CHANGELOG section, and release notes over GitHub's 125,000
   characters.
3. **Bumps** `package.json` and the version in `skill/SKILL.md`'s frontmatter, stamps the date into
   the `## X.Y.Z - unreleased` heading, so it matches the publish, runs `npm install` (the lockfile)
   and `npm run build`, and refuses the release when `_dev_/skill-gate.mjs` finds the skill naming
   something the build lacks.
4. **Amends** the last commit with the bump (its message gains `[Version bumped to X.Y.Z]`), pushes
   `main` with `--force-with-lease`, and creates and pushes the annotated tag `vX.Y.Z`.
5. **Creates the GitHub release** `vX.Y.Z`. Its body is the version's CHANGELOG section, the
   install line and the compare link from the previous version.

If a step fails after the version changed, the script offers a rollback: `package.json`, the skill's
version and the CHANGELOG heading restored, the commit from before the amend restored (and force-pushed back if
it was pushed), and the tag deleted locally and on `origin`.

The script does not publish to npm. The release's `published` event runs
`.github/workflows/publish.yml` in the `npm-publish` environment: `npm ci`, `npm run check`,
`npm test -- --run`, `npm run package`, `node _dev_/skill-gate.mjs`, then `npm publish --provenance`,
then the post to Langsys Logs.

## The Langsys Logs post

Every version on npm is posted to the Langsys Logs channel in Mattermost by the `langsys` bot, as
the Langsys API posts its own notices and as every Langsys SDK's release is (spec REL-1). The step
after `npm publish --provenance` runs `_dev_/announce-release.sh`, only when the publish succeeded,
so a version that is not on npm is never posted. It reads the release from the event that started
the run (`$GITHUB_EVENT_PATH`), waits up to five minutes for
`npm view langsys-js-svelte@X.Y.Z version --prefer-online` to list the version, and sends
`POST $MATTERMOST_BASE_URL/posts` with `{"channel_id": …, "message": …}`. The message:

- `**langsys-js-svelte X.Y.Z** released`, or `**langsys-js-svelte X.Y.Z** (pre-release) released`
  when the version has a semver pre-release part (`4.2.0-beta.1`). The number alone decides: a
  maintenance release of an older line goes out under a dist-tag other than `latest`, since npm
  refuses to tag a version lower than `latest` as `latest`, and every app on that line installs it;
  GitHub's pre-release flag says nothing about what npm installs.
- The release's notes: carriage returns dropped, trailing whitespace trimmed, and cut at 3,000
  code points with `…`. A fence the cut leaves open is closed after the `…` with its own character
  and length, or Mattermost would render the links as code. Every `@` followed by `all`, `channel`
  or `here`, in any case and whatever follows (`@Channel:`, `@allison`), gets a zero-width space
  after it, so the post never notifies the whole channel; other `@` words, such as `@babel/core`,
  are left as written. Empty notes leave no line.
- A blank line, and the links to the version on npm and to
  `https://github.com/langsys/langsys-js-svelte/releases/tag/vX.Y.Z`.

The notes go from a file into `jq`, never through an environment variable or an argument: a release
body can reach 125,000 characters, and Linux allows one variable or one argument 128 KiB. `jq`
cleans and cuts them as code points, finding the trailing whitespace by scanning back from the end,
and only the 3,000-code-point cut meets a regular expression: jq's slow sharply as their matches
grow, and an end-anchored trim over a long body takes seconds.

- **The bot** posts with three repository secrets: `MATTERMOST_BASE_URL` (the API root, ending in
  `/api/v4`), `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`, the values the Langsys API's
  own config holds. The step reads them from its `env:`. The token reaches `curl` in a header file,
  never on its command line; no secret is printed, and curl's own messages, which can name the host,
  are discarded.
- **A failed post never fails the release**, which is on npm by then. A missing secret, a refused
  post or an unreachable server is a `::warning::` on the run saying the release could not be
  posted, and the step is `continue-on-error`. Every npm read has a 20-second timeout and no
  retries, and the step's 10-minute limit is longer than the five-minute window, so the window ends
  the waiting: when npm has not listed the version by then, the step warns that it is announcing it
  anyway, and posts. Re-running a run that posted posts again.
- **The post as a release would make it, without posting:** the same script with `--dry-run`. It
  reads the release with `gh api repos/langsys/langsys-js-svelte/releases/tags/<tag>`, or
  `releases/latest` without a tag, into a file shaped like the release event (`{"release": …}`; a
  tag with no release reads as one with empty notes), and prints the post between
  `::stop-commands::` markers, so no line of the notes runs as a workflow command, with the channel
  shown as `<MATTERMOST_BOT_CHANNEL_ID>`. It is handed only whether each secret is set
  (`HAS_MATTERMOST_BOT_TOKEN: ${{ secrets.MATTERMOST_BOT_TOKEN != '' }}`), says which are missing,
  and posts nothing. CI's check job runs it on the latest release on every push and pull request.
  Give it a tag to see another release's post. Locally that is
  `bash _dev_/announce-release.sh --dry-run vX.Y.Z`; from the Actions tab, the _Publish to npm_
  workflow run by hand (`gh workflow run publish.yml -f tag=vX.Y.Z`) runs only that dry run, and
  publishes nothing.
- **The test**, `node --test _dev_/announce-release.test.mjs`, also in CI's check job, runs the
  script from release event files against a stand-in for Mattermost's API that accepts only the post
  above, with stand-ins for `npm` (and the real npm against a registry that never answers) and `gh`,
  and a recorder in front of `curl`. It reads both workflows' wiring too: the step after the
  publish, only on its success, `continue-on-error`, its time limit, no release notes in its `env:`
  or `run:`, each secret under the name the script reads, and dry runs handed only whether each
  secret is set.

## Trusted publishing

Three settings must agree, or the workflow fails at the publish step:

- the GitHub Environment `npm-publish`;
- npm's trusted publisher for the package: environment `npm-publish`, workflow `publish.yml`;
- `environment: npm-publish` in `.github/workflows/publish.yml`.

Publishing through OIDC needs npm 11.5.1 or later, and Node 22 ships npm 10, so the workflow
installs npm 12. `ci.yml` installs the same major, so a pull request's CI runs the npm that
publishes: a change in npm's behaviour, such as the shape of `npm pack --json` the skill check
reads, fails the pull request rather than the publish. CI checks a release before its tag only on a
pull request, since the release script pushes `main` and the tag together and CI on that commit runs
beside the publish. Each run installs the newest npm 12, so a pull request's CI and a later publish
can differ by a minor version. Change the major in both workflows together.

## After the release

- The Publish run: https://github.com/langsys/langsys-js-svelte/actions. The last step's warnings
  say what happened to the post: "could not be posted" means Langsys Logs did not get it, and
  "announcing it anyway" means it was posted before npm served the version.
- The published version: `npm view langsys-js-svelte@X.Y.Z version dist.integrity`, and its date,
  which the CHANGELOG heading carries: `npm view langsys-js-svelte time --json`.

## When the publish fails

The GitHub release and the tag stay, and no npm version exists for them. A re-run of the workflow
publishes the tag's commit, so:

- A cause outside the code, such as the trusted-publisher settings or a registry outage: fix it,
  then re-run the failed job from the Actions tab.
- A cause in the code: fix it on `main` and release the next version. The script refuses a
  version whose tag exists.
