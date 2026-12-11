# Publishing langsys-js-svelte

Every push to `main` is released, by `.github/workflows/publish.yml` once CI passes on it, with
the version, tag and notes its markers give, as the Langsys API's deploys release (spec REL-2),
and announced in the Langsys Logs channel in Mattermost (REL-1). A release is a merge: nothing is
released from a maintainer's machine, and there is no npm token anywhere, since the workflow
publishes through npm **trusted publishing** (OIDC).

## Releasing a change

Merge a pull request into `main`. The markers go on the last line of its description, a line of
nothing but markers (`[bump:minor] [deploy_summary]`), as on a langsys merge request; a marker
written in a sentence is never read, and one on a line of its own inside a fenced code block is.
Keep that line to 72 characters or fewer: the pull request's dry run fails a longer one.

| Marker                                         | The release                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `[version:X.Y.Z]`                              | exactly that version, which must be above the last                |
| `[bump:none]`                                  | nothing: no publish, no tag, no GitHub release, no post           |
| `[bump:major]`, `[bump:minor]`, `[bump:patch]` | that bump of the last version                                     |
| none                                           | a patch                                                           |
| `[deploy_summary]`                             | the description, without its marker lines, is the release's notes |
| `[skip notification]`                          | no Langsys Logs post, unless `[notify]` is beside it              |

The merge's markers decide; only when they hold no version marker do those of the commits since
the last version's tag, with `[bump:none]` taken out of them, since only the merge withholds a
release. Among the markers read, `[version:X.Y.Z]` comes first, then `[bump:none]`, then major,
minor and patch. Every version is a plain `X.Y.Z`: a version marker the run does not know, in any
letter case and with any spaces inside its brackets (`[version:2.0.0-beta.1]`, `[version:2.03.0]`,
`[bump:minro]`, `[Bump:Minor]`, `[ bump:minor]`), fails it, and so do two different
`[version:X.Y.Z]` among the lines read; a `[version:X.Y.Z]` on the merge settles it, since the
merge's lines are then the only ones read.

The last version is the highest `vX.Y.Z` tag in the repository; tags such as
`v-last-svelte4-compat` are not versions. A release must be above it and above every version npm
lists. Without `[deploy_summary]`, the notes are the subjects of the commits since the last
version's tag, newest first, as a list of at most 15, without merge commits, subjects starting
`Release v`, `[bump:` or `[version:`, or commits with `[skip changelog]` on a marker line.

### How a merge is read

The run reads a commit as its subject line, as it is, and its text, the part of its message below
that line. GitHub writes a pull request's description into the merge commit hard-wrapped at 72
columns, every longer line broken at its spaces and the lines a break makes unindented, so the
commit itself would give notes with their bullets broken, and a marker named in a sentence could
stand alone on a line and count. A merge's text is therefore its pull request's description: the
run asks GitHub for the pull requests of the commit (`gh api
repos/langsys/langsys-js-svelte/commits/<sha>/pulls`, the job holding `pull-requests: read`), takes
the merged one whose `merge_commit_sha` is the commit, and reads its description, without carriage
returns, when it equals the commit's body once every space, tab, carriage return and line feed is
removed from both. A line of the description is a marker line only when the commit's body holds the
same line, so text changed after the merge never chooses a version. Only a commit whose body holds a
marker line is looked up, since no other one can read differently; a commit no pull request merged,
a direct push included, is read as its body.

A description edited after its merge equals the body no more, and neither text is then the one
merged as written. On the merge being released, the run fails before anything is published: put the
description back as it was merged and re-run the run. On an earlier merge since the last tag, read
only for the markers that suggest a bump, the run reads the merge commit's body. A lookup GitHub
answers with an error fails the run before anything is published.

The repository merges only with merge commits, which carry the pull request's title and
description; squash and rebase merging are off, so the commits a merge brings are the ones its dry
run reads. Every pull request runs the _Release_ workflow's dry run, which prints the version and
notes its merge would release, read from its title and description as the merge will hold them and
from the merges since the last tag through their pull requests, so a wrong marker shows before the
merge. It also fails a marker line longer than 72 characters, which the merge commit would hold
split.
A merge whose message holds `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or
`[actions skip]` starts no workflow, so the next merge's run releases it.

To merge without releasing, put `[bump:none]` on it: the next release takes in every commit since
the last tag, so repositories that ship together merge with `[bump:none]` until all are ready.

## What a release run does

1. **CI**, `ci.yml` called from the workflow, which runs on its own only for pull requests and
   other branches, so a merge runs it once. Nothing else runs if it fails.
2. **The version and notes**, `bash _dev_/release.sh plan`, which fails before anything is
   published when the markers or the version are refused, a lookup fails, or the merge's
   description was edited after it (above).
3. **The build**: `npm ci`, the version stamped into `package.json` and `skill/SKILL.md`'s
   frontmatter (`release.sh stamp`), `npm run package`, and `node _dev_/skill-gate.mjs`. The
   version lives in its tag alone: on `main` both files say `0.0.0`, and the workflow commits
   nothing, where a commit would race the next merge. No code reads the package's version.
4. **The publish**, `release.sh publish`: `npm publish --provenance`, then the tag `vX.Y.Z` on the
   merge and its GitHub release with the notes (`gh release create --target <commit>
--notes-file <file>`), made with the workflow's own token. The tag comes after the publish, so a
   publish that fails leaves the version free for the next run.
5. **The post** to Langsys Logs, below.

Pushes to `main` run one whole run at a time, CI included: they wait in one queue
(`concurrency: { group: ${{ github.event_name == 'push' && 'release' || github.run_id }}, queue:
max }` on the workflow, up to 100, in the order they started waiting), and a run in progress is
never cancelled. Merges are released in the order they reached `main`, each by its own run, with
its own markers, counting from the tag the run before it pushed; a merge's CI runs once the
previous merge's release is done. Every other run, such as a pull request's dry run, has a group of
its own and never joins the queue. When a run comes after a later merge's release anyway (a re-run
of an old merge's run, or one GitHub started out of turn), so that the last version's tag sits on a
commit that descends from its merge, that release holds the merge's changes: the run releases and
posts nothing, and finishes green. A last version's tag on a commit the merge neither holds nor
leads to fails the run.

A merge that already carries its `vX.Y.Z` tag is released as that version whatever its markers say,
without those checks, so its run can be re-run: the re-run publishes nothing npm already lists,
makes the GitHub release only if the tag has none, and posts again unless the merge's markers
silence the post. A re-run never publishes a version npm lacks below one it lists, which only a tag
pushed by hand can call for: it fails before its publish. Every other merge whose version npm
already lists fails before its publish: that version holds other code.

Until the last version's tag is on a commit that holds `_dev_/release.sh`, which is until the first
release made on a push to `main`, every push's HEAD carries `[version:X.Y.Z]`, which releases that
version, or `[bump:none]`, which merges without releasing; anything else, a marker on an earlier
commit included, fails the run before anything is published. `main` may hold changes past the last
tag that a computed patch would hand to every app on the line, and the merge that adds the workflow
is not the only one that can reach them: its own run may fail, or it may hold with `[bump:none]`,
and the merges after it then meet the same rule. In a repository with no version tag the same rule
makes a first version chosen, never computed.

The release test, `node --test _dev_/release.test.mjs` in CI's check job, covers:

- the version and notes the plan gives for git histories it builds, against a stand-in npm that
  lists the versions each names. Directive lines, and the marker they name, are read as the Langsys
  API's `deploy-server.sh` reads them, and a control shows that a parser reading markers anywhere
  fails the vector of a marker in a sentence. The plan also refuses what a deploy would take, such as
  a marker it does not know or two different named versions;
- the stamp;
- a merge read through its pull request, against a stand-in GitHub that answers the lookup of the
  commits each vector names and refuses every other request: a description with a 200-column line,
  a nested bullet and a sentence whose marker the wrap leaves alone on a line of the merge commit,
  merged with the commit wrapped as GitHub wraps it, gives the description's notes and no marker,
  on the merge and in the dry run alike; a description edited after the merge fails on the merge and
  is read from its body on an earlier one; one edited in whitespace alone is read; a commit on the
  branch, a pull request not merged, a lookup that fails, a commit never looked up, and a marker
  line over 72 characters in the dry run. Controls show that a run reading the merge commit's body
  as it is fails the wrap vector, and one reading the description without comparing it fails the
  edited-description vector;
- the publish, the tag and the release against stand-ins for `npm` and `gh`, re-runs included, and
  a re-run below a version npm lists;
- the pull request's dry run;
- whether a merge withholds its release, for the failure notice;
- the workflow's wiring, including that the jobs that read a merge through its pull request may read
  pull requests and hand gh the workflow's token, and that no workflow hands a commit message, a
  description or release notes to a step through an expression.

The repository's settings are checked by hand, once they are set, signed in as one of its admins:
GitHub shows the merge settings to no one else.
`CHECK_GITHUB_SETTINGS=1 node --test _dev_/release.test.mjs` reads back that merges are merge
commits only, titled and written as the pull request (`PR_TITLE`, `PR_BODY`), with squash and
rebase off, and that the `npm-publish` environment lets `main` deploy.

## The Langsys Logs post

Every version on npm is posted to the Langsys Logs channel in Mattermost by the `langsys` bot, as
the Langsys API posts its own notices and as every Langsys SDK's release is (spec REL-1). The step
after the publish runs `_dev_/announce-release.sh vX.Y.Z`, only when the publish, the tag and the
GitHub release succeeded, so a version that is not on npm is never posted. It reads the release with
`gh api repos/langsys/langsys-js-svelte/releases/tags/vX.Y.Z` into a file shaped like a release
event (`{"release": …}`; a tag with no release reads as one with empty notes), waits up to five
minutes for `npm view langsys-js-svelte@X.Y.Z version --prefer-online` to list the version, and
sends `POST $MATTERMOST_BASE_URL/posts` with `{"channel_id": …, "message": …}`. The message is laid
out as the Langsys API's deploy notice is, so every post in the channel reads the same way:

```
##### langsys-js-svelte - :rocket: Release vX.Y.Z successful
`Version` X.Y.Z
`Registry` [npm](https://www.npmjs.com/package/langsys-js-svelte/v/X.Y.Z)
`Release notes` [GitHub](https://github.com/langsys/langsys-js-svelte/releases/tag/vX.Y.Z)
`Duration` <seconds>s

**Changes:**
<the release's notes>
```

- **Duration** is the whole seconds from the run's start to the post: the run's `run_started_at`,
  read with `gh api repos/langsys/langsys-js-svelte/actions/runs/<run id>` (the job holds
  `actions: read`). A read that fails leaves the line out.
- **The notes** come last, as the deploy notice puts its changes after its facts: carriage returns
  dropped, trailing whitespace trimmed, and cut at 3,000 code points with `…`. A code block or a list the cut leaves open runs to the end of the post and holds
  only notes, so it never reaches the links, and nothing is appended to close it: whether a cut
  leaves a block open depends on CommonMark's whole reading of list items (a fence on the marker
  line, lazy continuation lines, tabs), and a closing fence written where none is open opens a
  block instead. Every `@` followed by `all`, `channel` or `here`, in any case and whatever follows
  (`@Channel:`, `@allison`), gets a zero-width space after it, so the post never notifies the whole
  channel. Mattermost decodes HTML character references before it looks for mentions, so the `@`
  and any of the word's letters count written as one too (`&#64;channel`, `&commat;here`,
  `@&#99;hannel`), with any number of digits. A reference without its `;` is plain text to
  Mattermost and is left as written (`&#64channel`), as are other `@` words, such as
  `@babel/core`. Empty notes leave out the blank line and `**Changes:**`, and the post ends at its
  last fact.

The notes go from a file into `jq`, never through an environment variable or an argument: a release
body can reach 125,000 characters, and Linux allows one variable or one argument 128 KiB. `jq`
cleans and cuts them as code points, finding the trailing whitespace by scanning back from the end,
and only the 3,000-code-point cut meets a regular expression: jq's slow sharply as their matches
grow, and an end-anchored trim over a long body takes seconds.

A run that fails, from its CI to its GitHub release, is reported in the same channel by the
workflow's `report-failure` job, which runs only when a job before it failed (`if: failure()`),
laid out as the deploy notice of a failed deploy:

```
##### langsys-js-svelte - :rotating_light: Release vX.Y.Z failed
`Version` X.Y.Z
`Failed at` release
`Run` [<run id>](https://github.com/langsys/langsys-js-svelte/actions/runs/<run id>)
`Duration` <seconds>s
```

Before the run had its version, the heading reads `Release failed` and the `Version` line is left
out; `Failed at` names `ci` or `release`. It goes out whatever `[skip notification]` says, as the Langsys
API's deploy reports every failure; a merge carrying `[bump:none]`, which releases nothing, and a
pull request's dry run report none (`release.sh held` reads the merge's markers, through its pull
request; a merge it cannot read that way withholds nothing, so the failure is reported). It is the same
script, `--failed <job> [vX.Y.Z]`, with the same handling of the secrets and the same warnings.

- **The bot** posts with three repository secrets: `MATTERMOST_BASE_URL` (the API root, ending in
  `/api/v4`), `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`, the values the Langsys API's
  own config holds. The step reads them from its `env:`; the script drops any whitespace a paste
  left around a value, and keeps them out of the environment of every program it runs but `jq`,
  which is handed the channel. The token reaches `curl` as a header and the URL as a config line,
  each read from a file, never on its command line; no secret is printed, and curl's own messages,
  which can name the host, are discarded.
- **A failed post never fails the release**, which is on npm by then, nor a failed notice the run.
  A missing secret, a refused post or an unreachable server is a `::warning::` on the run saying
  the release could not be posted, or the failed release could not be reported, and both steps are
  `continue-on-error`. Every npm read has a 20-second timeout and no retries, the post a 30-second
  one, and the step's 10-minute limit is longer than the five-minute window, so the window ends the
  waiting: when npm has not listed the version by then, the step warns that it is announcing it
  anyway, and posts. Re-running a release's run posts it again.
- **The post as a release would make it, without posting:** the same script with `--dry-run`. It
  reads the release the same way, or `releases/latest` without a tag, and prints the post between
  `::stop-commands::` markers, so no line of the notes runs as a workflow command, with the channel
  shown as `<MATTERMOST_BOT_CHANNEL_ID>`, and the `Duration` of its own run, or none outside
  GitHub, where there is no run to read. It is handed only whether each secret is set
  (`HAS_MATTERMOST_BOT_TOKEN: ${{ secrets.MATTERMOST_BOT_TOKEN != '' }}`), says which are missing,
  and posts nothing. CI's check job runs it on the latest release on every pull request and every
  push. Give it a tag to see another release's post, or `--failed <job>` for the failure notice.
  Locally that is `bash _dev_/announce-release.sh --dry-run vX.Y.Z`; from the Actions tab, the
  _Release_ workflow run by hand (`gh workflow run publish.yml -f tag=vX.Y.Z`) runs only that dry
  run, and publishes nothing.
- **The test**, `node --test _dev_/announce-release.test.mjs`, also in CI's check job, runs the
  script for releases a stand-in for `gh` serves, against a stand-in for Mattermost's API that
  accepts only the post above, a stand-in for `npm` that answers only the read above (and the real
  npm, and the post, against a server that never answers), and recorders in front of `curl` and
  `jq` that note their command line and which secrets their environment holds. A run still going
  after a minute is killed and fails its test. Posts cut inside a code block, a fence under a list
  item or on its marker line, and a list item's paragraph are rendered with both of Mattermost's
  renderers, which must show the links as links: its fork of marked on the web and desktop, kept in
  `_dev_/vendor/mattermost-marked/` as the commit Mattermost's webapp pins (it is not on npm; the
  test checks its hash), and `commonmark` for the mobile apps. Each post's mentions are read as
  Mattermost's server reads them, with character references decoded and neighbouring text joined,
  and none may notify the channel. The `Duration` line gives the seconds since the start a stand-in
  run reports, and is left out when that can't be read. It covers the failure notice too, and reads
  both workflows' wiring: the post right after the publish, only on its success,
  `continue-on-error`, its time limit, no release notes in its `env:` or `run:`, each secret under
  the name the script reads, dry runs handed only whether each secret is set, the failure job only on
  a failure, never silenced by `[skip notification]` and silent for a merge carrying `[bump:none]`,
  and `actions: read` on every job that posts or prints a post. `ci.yml`'s check job holds it too,
  so `publish.yml`'s `ci` job grants it: a called workflow's job asking for more than its caller
  grants fails the whole run at its start.

## Trusted publishing

Three settings must agree, or the workflow fails at the publish step:

- the GitHub Environment `npm-publish`, whose deployment rules let `main` deploy;
- npm's trusted publisher for the package: environment `npm-publish`, workflow `publish.yml`;
- `environment: npm-publish` in `.github/workflows/publish.yml`.

Publishing through OIDC needs npm 11.5.1 or later, and Node 22 ships npm 10, so the workflow
installs npm 12. `ci.yml` installs the same major, so a pull request's CI runs the npm that
publishes: a change in npm's behaviour, such as the shape of `npm pack --json` the skill check
reads, fails the pull request rather than the publish. Each run installs the newest npm 12, so a
pull request's CI and a later publish can differ by a minor version. Change the major in both
workflows together.

## After the release

- The _Release_ run: https://github.com/langsys/langsys-js-svelte/actions. The plan step names the
  version and prints the notes. The post step's warnings say what happened to the post: "could not
  be posted" means Langsys Logs did not get it, and a re-run sends it; "announcing it anyway" means
  it was posted before npm served the version.
- The release and its notes: https://github.com/langsys/langsys-js-svelte/releases.
- The published version: `npm view langsys-js-svelte@X.Y.Z version dist.integrity`, and its date:
  `npm view langsys-js-svelte time --json`.

## When a release fails

Langsys Logs gets the failure notice, with a link to the run and the job that failed.

- **Before the publish** (CI, or markers or a version the plan refuses): nothing is released. Fix
  it and merge again, or re-run the run for a cause outside the code, such as a pull-request lookup
  GitHub failed. When the merge's description was edited after the merge, put it back as it was
  merged and re-run the run. A marker the plan refuses
  stays among the commits the next merge reads, so that merge fails the same way unless its own HEAD
  carries `[version:X.Y.Z]` or a `[bump:…]`, which settles the version without reading the commits
  before it.
- **At the publish** (a registry outage, the trusted-publisher settings): there is no tag and no
  GitHub release, and the version is free. For a cause outside the code, fix it and re-run the
  failed run from the Actions tab; for a cause in the code, fix it and merge, and that run counts to
  the same version.
- **After the publish, before the tag**: npm has the version and git has no tag, so the next run
  that counts to it fails before its publish. Push the tag on the first run's commit by hand
  (`git tag vX.Y.Z <commit> && git push origin vX.Y.Z`), re-run that run, which makes the GitHub
  release and posts it, then re-run the later merges' failed runs.
