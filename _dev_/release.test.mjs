/**
 * _dev_/release.sh, the release publish.yml makes of every push to main (spec REL-2): the version, tag
 * and notes it plans from git histories built here, its directive lines and their marker read as the
 * Langsys API's deploy-server.sh reads them (its _directive_lines and _bump_marker), with the refusals
 * a deploy does not make; a merge read through its pull request, whose description GitHub writes into
 * the merge commit wrapped at 72 columns, against a stand-in GitHub that answers the lookup; the version
 * stamped into the build; the publish, the tag and the GitHub release against stand-ins for `npm` and
 * `gh`, re-runs included; a pull request's dry run; whether HEAD withholds its release, for the
 * failure notice; and the release workflow's wiring. `node --test _dev_/release.test.mjs` (CI's
 * check job, on Linux); needs bash, git, jq and npm, and no network.
 *
 * With CHECK_GITHUB_SETTINGS=1 it also reads the repository's merge settings and its npm-publish
 * environment back from GitHub with `gh api`, signed in as one of its admins: GitHub shows the merge
 * settings to no one else. That check runs once per repository, by hand, once they are set.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, '_dev_', 'release.sh');
const WORKFLOWS = join(ROOT, '.github', 'workflows');
const REPO = 'langsys/langsys-js-svelte';
const GIT_ENV = {
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release@example.test',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release@example.test',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
};

let work;
let bin;
let runs = 0;

const lines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean);

before(() => {
    work = mkdtempSync(join(tmpdir(), 'release-'));
    bin = join(work, 'bin');
    mkdirSync(bin);
    // npm: `view <package> versions --json` lists FAKE_NPM_LISTED as npm does (a string for one
    // version, E404 for none, a network error with FAKE_NPM_DOWN); `view <package>@<version>` answers
    // for one of them; and `publish` is refused for one of them, as npm refuses a version it has.
    // Every call logged.
    stub(
        'npm',
        `printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
case "$1 $3" in
    "view versions")
        [ -z "\${FAKE_NPM_DOWN:-}" ] || { echo "npm error code ETIMEDOUT" >&2; exit 1; }
        set -- $FAKE_NPM_LISTED
        case $# in
            0) echo "npm error code E404" >&2; exit 1 ;;
            1) printf '"%s"\\n' "$1" ;;
            *) printf '%s\\n' "$@" | jq -R . | jq -sc . ;;
        esac
        exit 0 ;;
esac
case "$1" in
    view) v=\${2##*@}; case " $FAKE_NPM_LISTED " in *" $v "*) echo "$v" ;; *) echo "npm error 404" >&2; exit 1 ;; esac ;;
    publish) v=$(jq -r .version package.json); case " $FAKE_NPM_LISTED " in *" $v "*) echo "npm error 403 cannot publish over $v" >&2; exit 1 ;; esac ;;
    *) exit 1 ;;
esac`
    );
    // gh: `release view` finds the releases in FAKE_GH_RELEASES; `release create` succeeds; the
    // pull-request lookup of a commit answers with the pull requests FAKE_GH_PULLS (a JSON file,
    // sha → list) names for it, an error where it names "error" (an empty list printed, then exit 1,
    // so only the exit status tells the failure), and [] for any other commit; every other request
    // is refused. Every call logged.
    stub(
        'gh',
        `printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
    "release view") case " $FAKE_GH_RELEASES " in *" $3 "*) exit 0 ;; *) echo "release not found" >&2; exit 1 ;; esac ;;
    "release create") exit 0 ;;
esac
case "$1 $#" in
    "api 2")
        case $2 in
            repos/*/*/commits/*/pulls\\?per_page=100)
                sha=\${2#repos/*/*/commits/}
                sha=\${sha%%/pulls*}
                answer=$(jq -c --arg sha "$sha" '.[$sha] // []' "\${FAKE_GH_PULLS:-/dev/null}" 2>/dev/null) || answer='[]'
                [ -n "$answer" ] || answer='[]'
                [ "$answer" != '"error"' ] || { echo '[]'; echo 'gh: Server Error (HTTP 502)' >&2; exit 1; }
                printf '%s\\n' "$answer"
                exit 0 ;;
        esac ;;
esac
echo "the stand-in answers no such request: $*" >&2
exit 1`
    );
});

after(() => rmSync(work, { recursive: true, force: true }));

function stub(name, body) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
}

function git(dir, args, input, time) {
    const dates = time ? { GIT_AUTHOR_DATE: `@${time} +0000`, GIT_COMMITTER_DATE: `@${time} +0000` } : {};
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, env: { ...process.env, ...GIT_ENV, ...dates } });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
}

/**
 * A repository built commit by commit, a minute apart. Its first commit holds package.json, as main
 * does, and _dev_/release.sh, as main does once it releases on merge, unless withScript is false.
 */
class History {
    constructor({ withScript = true } = {}) {
        this.dir = mkdtempSync(join(work, 'repo-'));
        this.time = 1_765_000_000;
        // What the stand-in GitHub lists for each commit's pull-request lookup.
        this.pulls = {};
        git(this.dir, ['init', '-q', '-b', 'main']);
        writeFileSync(join(this.dir, 'package.json'), JSON.stringify({ name: 'langsys-js-svelte', version: '0.0.0' }));
        if (withScript) this.commit('Add the release script', { file: '_dev_/release.sh' });
        else this.commit('First commit');
    }

    commit(message, { file } = {}) {
        this.time += 60;
        const path = join(this.dir, file ?? `change-${this.time}.txt`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${this.time}\n`);
        git(this.dir, ['add', '-A']);
        // Verbatim, as GitHub writes a merge's message: a description's CRLF line ends stay.
        git(this.dir, ['commit', '-q', '--cleanup=verbatim', '-F', '-'], message, this.time);
        return this;
    }

    tag(name, { annotated = false } = {}) {
        this.time += 60;
        git(this.dir, annotated ? ['tag', '-a', name, '-m', name] : ['tag', name], undefined, this.time);
        return this;
    }

    branch(name) {
        git(this.dir, ['checkout', '-q', '-b', name]);
        return this;
    }

    checkout(name) {
        git(this.dir, ['checkout', '-q', name]);
        return this;
    }

    merge(name, message) {
        this.time += 60;
        git(this.dir, ['merge', '-q', '--no-ff', '--cleanup=verbatim', '-m', message, name], undefined, this.time);
        return this;
    }

    /**
     * Merges the branch as GitHub merges a pull request: titled as it is, its description below,
     * wrapped at 72 columns; GitHub then lists the pull request, merged as that commit, for the merge
     * and for each commit the branch brought.
     */
    mergePullRequest(name, title, description, { number = 7 } = {}) {
        const brought = git(this.dir, ['rev-list', `HEAD..${name}`])
            .split('\n')
            .filter(Boolean);
        this.merge(name, `${title} (#${number})\n\n${wrap(description)}`);
        for (const sha of [this.head, ...brought]) this.pullRequest(description, { sha, mergedAs: this.head, number });
        return this;
    }

    /** GitHub lists a pull request for the commit: merged as mergedAs, or not merged. */
    pullRequest(description, { sha = this.head, mergedAs = sha, merged = true, number = 7 } = {}) {
        if (!Array.isArray(this.pulls[sha])) this.pulls[sha] = [];
        this.pulls[sha].push({ number, merged_at: merged ? '2026-12-11T17:18:38Z' : null, merge_commit_sha: mergedAs, body: description });
        return this;
    }

    /** The commit's pull-request lookup answers with an error. */
    lookupFails(sha = this.head) {
        this.pulls[sha] = 'error';
        return this;
    }

    get head() {
        return git(this.dir, ['rev-parse', 'HEAD']);
    }

    /**
     * `release.sh plan` or another subcommand, against the stand-ins, npm listing FAKE_NPM_LISTED: its
     * exit code and stdout, the outputs it wrote, the file it wrote them to, the notes, and the calls
     * it made.
     */
    plan(args = [], env = {}, script = SCRIPT, command = 'plan') {
        const id = ++runs;
        const output = join(work, `output-${id}`);
        const summary = join(work, `summary-${id}.md`);
        const log = join(work, `log-${id}`);
        const pulls = join(work, `pulls-${id}.json`);
        writeFileSync(output, '');
        writeFileSync(log, '');
        writeFileSync(pulls, JSON.stringify(this.pulls));
        const result = spawnSync('bash', [script, command, ...args], {
            cwd: this.dir,
            encoding: 'utf8',
            timeout: 60_000,
            env: {
                PATH: `${bin}:${process.env.PATH}`,
                HOME: process.env.HOME,
                ...GIT_ENV,
                GITHUB_OUTPUT: output,
                RELEASE_SUMMARY: summary,
                FAKE_LOG: log,
                FAKE_GH_PULLS: pulls,
                FAKE_NPM_LISTED: '',
                ...env,
            },
        });
        const outputs = Object.fromEntries(lines(output).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
        return {
            code: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            ...outputs,
            outputFile: output,
            summaryFile: summary,
            notes: outputs.summary && readFileSync(summary, 'utf8'),
            log: lines(log),
        };
    }

    /** `release.sh held`: held=yes or held=no. */
    held() {
        const result = this.plan([], {}, SCRIPT, 'held');
        assert.equal(result.code, 0, result.stdout + result.stderr);
        return result.held;
    }

    /** `release.sh publish` against the stand-ins, with package.json as the build stamped it. */
    publish(version, summary, env = {}) {
        writeFileSync(join(this.dir, 'package.json'), JSON.stringify({ name: 'langsys-js-svelte', version }));
        const log = join(work, `log-${++runs}`);
        writeFileSync(log, '');
        const result = spawnSync('bash', [SCRIPT, 'publish', version, summary], {
            cwd: this.dir,
            encoding: 'utf8',
            timeout: 60_000,
            env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, ...GIT_ENV, FAKE_LOG: log, FAKE_NPM_LISTED: '', FAKE_GH_RELEASES: '', ...env },
        });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr, log: lines(log) };
    }
}

/**
 * The text as GitHub writes a pull request's description into its merge commit: carriage returns
 * dropped, and every line longer than 72 columns broken at its spaces, as many words to a line as fit,
 * the lines a break makes without the line's indentation.
 */
function wrap(text, width = 72) {
    return text
        .replace(/\r/g, '')
        .split('\n')
        .flatMap((line) => {
            if (line.length <= width) return [line];
            const indent = line.match(/^\s*/)[0];
            const words = line.slice(indent.length).split(' ');
            const wrapped = [];
            let current = indent + words.shift();
            for (const word of words) {
                if (`${current} ${word}`.length > width) {
                    wrapped.push(current);
                    current = word;
                } else current += ` ${word}`;
            }
            wrapped.push(current);
            return wrapped;
        })
        .join('\n');
}

/** The pull-request lookup of a commit, as the run asks for it. */
const lookup = (sha) => `gh api repos/{owner}/{repo}/commits/${sha}/pulls?per_page=100`;
const NPM_VERSIONS = 'npm view langsys-js-svelte versions --json --prefer-online --fetch-retries=0 --fetch-timeout=20000';

/** The run plans a release of the version. */
function releases(plan, version) {
    assert.equal(plan.code, 0, plan.stdout + plan.stderr);
    assert.equal(plan.release, 'yes');
    assert.equal(plan.version, version);
    assert.equal(plan.tag, `v${version}`);
}

/** Deletes HEAD's commit object, so its ref still resolves and its message cannot be read. */
function loseHead(h) {
    const sha = h.head;
    rmSync(join(h.dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
}

/** The run fails with the error, and plans nothing. */
function fails(plan, error) {
    assert.equal(plan.code, 1, plan.stdout);
    assert.match(plan.stdout, error);
    assert.equal(plan.release, undefined);
}

const released41 = () => new History().commit('Fix the cache').tag('v4.1.0');

test('no marker anywhere gives a patch of the highest vX.Y.Z tag in the repository', () => {
    const h = new History().tag('v4.0.3').tag('v.1.1.5');
    h.commit('Fix the cache').tag('v4.1.0');
    // On the same commit as v4.1.0, and no version.
    h.tag('v-last-svelte4-compat', { annotated: true });
    h.commit('Add server message moves');
    const plan = h.plan([], { FAKE_NPM_LISTED: '4.0.3 4.1.0' });
    releases(plan, '4.1.1');
    assert.equal(plan.notify, 'yes');
    assert.equal(plan.notes, '- Add server message moves\n');
    assert.match(plan.stdout, /^Releases langsys-js-svelte 4\.1\.1 \(a patch bump of v4\.1\.0\); the Langsys Logs post: sent\.$/m);
    assert.deepEqual(plan.log, ['npm view langsys-js-svelte versions --json --prefer-online --fetch-retries=0 --fetch-timeout=20000']);
    // The highest tag, not the nearest: v4.1.0 on an earlier commit than v4.0.9.
    releases(new History().commit('Fix').tag('v4.1.0').commit('Backport').tag('v4.0.9').commit('Fix the docs').plan(), '4.1.1');
});

test('[bump:minor] on a directive line of HEAD gives a minor bump; the same words in a sentence give a patch', () => {
    releases(released41().commit('Add moves\n\nWhat it does.\n\n[bump:minor]').plan(), '4.2.0');
    releases(released41().commit('Add moves\r\n\r\nWhat it does.\r\n\r\n[bump:minor]\r\n').plan(), '4.2.0');
    releases(released41().commit('Add moves\n\n  [bump:minor]   [skip changelog]  ').plan(), '4.2.0');
    releases(released41().commit('Add moves\n\nThis reads [bump:minor] markers as the API does.').plan(), '4.1.1');
});

test('control: a parser that reads a marker anywhere, not only on a directive line, fails the sentence vector', () => {
    const lenient = join(work, 'release-anywhere.sh');
    const source = readFileSync(SCRIPT, 'utf8');
    const changed = source.replace(/^directive_lines\(\) \{\n.*\n\}$/m, `directive_lines() {\n    printf '%s\\n' "$1"\n}`);
    assert.notEqual(changed, source);
    writeFileSync(lenient, changed);
    const h = released41().commit('Add moves\n\nThis reads [bump:minor] markers as the API does.');
    releases(h.plan([], {}, lenient), '4.2.0');
});

test("a bump on HEAD outranks every earlier commit's marker", () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    h.commit('Rework the client\n\n[bump:major]').commit('Fix the rework\n\n[bump:patch]');
    releases(h.plan(), '1.0.1');
    const named = new History().commit('Fix').tag('v1.0.0').commit('Rework\n\n[version:2.0.0]').commit('Fix\n\n[bump:patch]');
    releases(named.plan(), '1.0.1');
});

test('[bump:none] on HEAD releases nothing; on an earlier commit only, it is taken out', () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    h.commit('Hold the release\n\n[bump:none]');
    const held = h.plan();
    assert.equal(held.code, 0);
    assert.equal(held.release, 'no');
    assert.equal(held.notify, 'no');
    assert.equal(held.notes, '');
    assert.match(held.stdout, /^Releases nothing \(\[bump:none\] on HEAD\)\.$/m);
    h.commit('Add moves\n\n[bump:minor]').commit('Fix the docs');
    releases(h.plan(), '1.1.0');
});

test('[version:X.Y.Z] releases exactly that version, which must be above the last tag and every version npm lists', () => {
    releases(new History().commit('Fix').tag('v1.4.2').commit('Rework\n\n[version:3.0.0] [bump:major]').plan(), '3.0.0');
    fails(released41().commit('Again\n\n[version:4.1.0]').plan(), /^::error::4\.1\.0 is not above the last version, 4\.1\.0$/m);
    fails(released41().commit('Older\n\n[version:4.0.9]').plan(), /^::error::4\.0\.9 is not above the last version, 4\.1\.0$/m);
    // npm lists a version no tag here names: published by hand, or from another line.
    const listed = released41().commit('Ship\n\n[version:4.2.0]');
    fails(listed.plan([], { FAKE_NPM_LISTED: '4.1.0 4.2.0' }), /^::error::4\.2\.0 is not above 4\.2\.0, which npm lists$/m);
    fails(listed.plan([], { FAKE_NPM_LISTED: '5.0.0' }), /^::error::4\.2\.0 is not above 5\.0\.0, which npm lists$/m);
    releases(listed.plan([], { FAKE_NPM_LISTED: '4.1.0 4.2.0-beta.1' }), '4.2.0');
    // Computed versions are held to npm's list too.
    fails(released41().commit('Fix').plan([], { FAKE_NPM_LISTED: '4.1.1' }), /^::error::4\.1\.1 is not above 4\.1\.1, which npm lists$/m);
});

test('a version marker it does not know fails the run, wherever it is read for the version', () => {
    const unknown = /^::error::\[[^\]]+\] is no version marker: the markers are \[version:X\.Y\.Z\] and \[bump:major\|minor\|patch\|none\]$/m;
    fails(released41().commit('Beta\n\n[version:2.0.0-beta.1]').plan(), unknown);
    fails(released41().commit('Padded\n\n[version:4.03.0]').plan(), unknown);
    releases(released41().commit('Zeros\n\n[version:10.0.0]').plan(), '10.0.0');
    fails(released41().commit('Typo\n\n[bump:minro] [deploy_summary]').plan(), unknown);
    // In another letter case, or with spaces inside its brackets, it is no marker either.
    for (const marker of ['[Bump:Minor]', '[ bump:minor]', '[bump: minor]', '[bump :minor ]', '[BUMP:none]', '[Version:5.0.0]', '[version: 5.0.0]']) {
        const plan = released41().commit(`Case\n\n${marker}`).plan();
        fails(plan, unknown);
        assert.ok(plan.stdout.includes(`::error::${marker} is no version marker`), marker);
    }
    // Read from an earlier commit when HEAD has no version marker; not read when HEAD has one.
    fails(released41().commit('Typo\n\n[bump:minro]').commit('Fix').plan(), unknown);
    releases(released41().commit('Typo\n\n[bump:minro]').commit('Fix\n\n[bump:patch]').plan(), '4.1.1');
    // In a sentence it is no marker at all.
    releases(released41().commit('Fix\n\nNever write [bump:minro] here.').plan(), '4.1.1');
});

test('two different named versions among the lines read fail the run; one on HEAD settles it', () => {
    const twice = /^::error::\[version:\d+\.\d+\.\d+\] \[version:\d+\.\d+\.\d+\] name different versions: a release has one$/m;
    fails(released41().commit('Ship\n\n[version:5.0.0]\n[version:4.5.0]').plan(), twice);
    const earlier = () => released41().commit('Rework\n\n[version:5.0.0]').commit('Rework again\n\n[version:4.5.0]');
    fails(earlier().commit('Fix').plan(), twice);
    releases(earlier().commit('Ship\n\n[version:5.0.0]').plan(), '5.0.0');
    // The same version named twice is one version.
    releases(released41().commit('Rework\n\n[version:5.0.0]').commit('Again\n\n[version:5.0.0]').commit('Fix').plan(), '5.0.0');
});

test("npm's versions are read before anything is released, and a package npm does not know has none", () => {
    fails(released41().commit('Fix').plan([], { FAKE_NPM_DOWN: '1' }), /^::error::npm's versions of langsys-js-svelte could not be read$/m);
    // E404: never published.
    releases(released41().commit('Fix').plan([], { FAKE_NPM_LISTED: '' }), '4.1.1');
    // A single version comes as a string, not a list.
    fails(released41().commit('Fix').plan([], { FAKE_NPM_LISTED: '9.0.0' }), /^::error::4\.1\.1 is not above 9\.0\.0, which npm lists$/m);
});

test('with no version tag, only [version:X.Y.Z] releases, with the subjects of every commit HEAD reaches', () => {
    const first = (message) => {
        const h = new History();
        for (let i = 1; i <= 16; i++) h.commit(`Change ${i}`);
        return h.commit(message);
    };
    const error = /^::error::a first release is named with \[version:X\.Y\.Z\] on HEAD, or held with \[bump:none\]$/m;
    fails(first('Ship').plan(), error);
    fails(first('Ship\n\n[bump:minor]').plan(), error);
    // Named on an earlier commit, it is not HEAD's.
    fails(first('Pick\n\n[version:0.1.0]').commit('Fix').plan(), error);
    assert.equal(first('Wait\n\n[bump:none]').plan().release, 'no');
    const plan = first('Ship\n\n[version:0.1.0]').plan();
    releases(plan, '0.1.0');
    assert.equal(plan.notes, ['- Ship', ...Array.from({ length: 14 }, (_, i) => `- Change ${16 - i}`)].join('\n') + '\n');
});

test('a merge a later release already holds releases and posts nothing, green; a tag on another line fails', () => {
    const h = released41().commit('Add moves');
    const older = h.head;
    h.commit('Fix the docs').tag('v4.1.2');
    git(h.dir, ['checkout', '-q', older]);
    const plan = h.plan();
    assert.equal(plan.code, 0, plan.stdout);
    assert.equal(plan.release, 'no');
    assert.equal(plan.notify, 'no');
    assert.match(plan.stdout, /^Releases nothing \(v4\.1\.2, on a later commit, already holds HEAD's changes\)\.$/m);
    // npm is never asked: nothing is released.
    assert.deepEqual(plan.log, []);

    const side = released41().branch('side').commit('Experiment').tag('v4.3.0').checkout('main').commit('Ship\n\n[version:4.4.0]');
    fails(side.plan(), /^::error::the last version's tag, v4\.3\.0, is on a commit HEAD neither holds nor leads to$/m);
});

test('a HEAD that already carries its tag is that version again, and a re-run publishes only what is missing', () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    h.commit('Add moves\n\n[bump:minor]').tag('v1.0.1');
    const plan = h.plan([], { FAKE_NPM_LISTED: '1.0.0 1.0.1' });
    releases(plan, '1.0.1');
    // Without the checks: npm already lists it. HEAD is read for its notes and its notification.
    assert.deepEqual(plan.log, [lookup(h.head), NPM_VERSIONS]);
    assert.equal(plan.notes, '- Add moves\n');
    // The announcement follows the plan, so it goes out once more.
    assert.equal(plan.notify, 'yes');
    assert.match(plan.stdout, /\(HEAD already carries v1\.0\.1: a re-run\)/);

    const view = 'npm view langsys-js-svelte@1.0.1 version --prefer-online --fetch-retries=0 --fetch-timeout=20000';
    const nothing = h.publish('1.0.1', plan.summary, { FAKE_NPM_LISTED: '1.0.1', FAKE_GH_RELEASES: 'v1.0.1' });
    assert.equal(nothing.code, 0, nothing.stdout);
    assert.deepEqual(nothing.log, [view, 'gh release view v1.0.1']);

    const missing = h.publish('1.0.1', plan.summary, { FAKE_NPM_LISTED: '1.0.1' });
    assert.equal(missing.code, 0, missing.stdout);
    assert.deepEqual(missing.log, [view, 'gh release view v1.0.1', `gh release create v1.0.1 --target ${h.head} --title v1.0.1 --notes-file ${plan.summary}`]);

    // Not yet on npm: published, then the release made.
    const unpublished = h.publish('1.0.1', plan.summary);
    assert.deepEqual(unpublished.log, [
        view,
        'npm publish --provenance',
        'gh release view v1.0.1',
        `gh release create v1.0.1 --target ${h.head} --title v1.0.1 --notes-file ${plan.summary}`,
    ]);
});

test('a release publishes, then tags HEAD and makes its GitHub release with the notes from their file', () => {
    const h = released41().commit('Add moves');
    const plan = h.plan();
    releases(plan, '4.1.1');
    const done = h.publish('4.1.1', plan.summary);
    assert.equal(done.code, 0, done.stdout);
    assert.deepEqual(done.log, [
        'npm publish --provenance',
        'gh release view v4.1.1',
        `gh release create v4.1.1 --target ${h.head} --title v4.1.1 --notes-file ${plan.summary}`,
    ]);
});

test('a version npm already lists on a HEAD without its tag fails at the publish too, and makes no tag', () => {
    const h = released41().commit('Add moves');
    const plan = h.plan();
    const refused = h.publish('4.1.1', plan.summary, { FAKE_NPM_LISTED: '4.1.1' });
    assert.equal(refused.code, 1);
    assert.match(refused.stdout, /^::error::npm did not publish langsys-js-svelte@4\.1\.1, so no tag or GitHub release is made$/m);
    assert.deepEqual(refused.log, ['npm publish --provenance']);
});

test('[deploy_summary] on HEAD makes its body the notes, without its directive lines or carriage returns', () => {
    const h = released41();
    h.commit("Server messages move (#7)\r\n\r\n### What's new\r\n\r\n- **Moves.** Text.\r\n\r\n[version:4.2.0] [deploy_summary]\r\n");
    const plan = h.plan();
    releases(plan, '4.2.0');
    assert.equal(plan.notes, "### What's new\n\n- **Moves.** Text.\n");
    // The step's outputs name the notes' file, and never hold the notes.
    assert.equal(plan.summary, plan.summaryFile);
    assert.doesNotMatch(readFileSync(plan.outputFile, 'utf8'), /Moves/);
    // A body of nothing but directive lines gives the subject list.
    const bare = released41().commit('Add moves\n\n[deploy_summary]').plan();
    assert.equal(bare.notes, '- Add moves\n');
});

test('without [deploy_summary] the notes list the subjects since the last tag, newest first, with no merges and no [skip changelog] commit', () => {
    const h = released41();
    h.branch('feature').commit('Add moves').commit('Tidy the tests\n\n[skip changelog]').checkout('main');
    h.merge('feature', "Merge branch 'feature'");
    h.commit('Name [skip changelog] in a sentence\n\nThis commit says [skip changelog] in a sentence.');
    h.commit('[bump:minor]').commit('Release v4.1.1').commit('[version:9.9.9] as prose is no marker').commit('Fix the docs');
    const plan = h.plan();
    releases(plan, '4.2.0');
    assert.equal(plan.notes, '- Fix the docs\n- Name [skip changelog] in a sentence\n- Add moves\n');
});

test('the subject list holds at most 15', () => {
    const h = released41();
    for (let i = 1; i <= 17; i++) h.commit(`Change ${i}`);
    const notes = h.plan().notes;
    assert.equal(notes, Array.from({ length: 15 }, (_, i) => `- Change ${17 - i}\n`).join(''));
});

test('[skip notification] on HEAD leaves the release unannounced, unless [notify] is beside it', () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    assert.equal(h.commit('Quiet\n\n[skip notification]').plan().notify, 'no');
    assert.equal(h.commit('Loud\n\n[skip notification] [notify]').plan().notify, 'yes');
    // Markers on earlier commits never silence one.
    assert.equal(h.commit('Quiet again\n\n[skip notification]').commit('Fix').plan().notify, 'yes');
});

test('held: only [bump:none] on a directive line of HEAD withholds its release, for the failure notice', () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    assert.equal(h.commit('Hold\r\n\r\n[bump:none]\r\n').held(), 'yes');
    assert.equal(h.commit('Fix\n\n[skip notification]').held(), 'no');
    assert.equal(h.commit('Name\n\n[version:2.0.0] [bump:none]').held(), 'no');
    assert.equal(h.commit('Prose\n\nThis says [bump:none] in a sentence.').held(), 'no');
    // A marker on an earlier commit never withholds HEAD's.
    assert.equal(h.commit('Hold\n\n[bump:none]').commit('Fix').held(), 'no');
    // A message that cannot be read withholds nothing, so the failure is reported.
    const lost = new History().commit('Hold\n\n[bump:none]');
    loseHead(lost);
    const result = lost.plan([], {}, SCRIPT, 'held');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.held, 'no');
    assert.match(result.stdout, /^::warning::HEAD's message could not be read, so the failure is reported$/m);
});

test('a HEAD whose message cannot be read fails the plan, naming it', () => {
    const h = new History().commit('Fix').tag('v1.0.0').commit('Ship\n\n[version:2.0.0]');
    loseHead(h);
    fails(h.plan(), /^::error::HEAD's message could not be read$/m);
});

test('a marker the plan refuses stays among the commits the next merge reads, until a HEAD names its own', () => {
    const error = /^::error::\[bump:minro\] is no version marker/m;
    const refused = () => new History().commit('Fix').tag('v1.0.0').commit('Add moves\n\n[bump:minro]');
    fails(refused().plan(), error);
    fails(refused().commit('Fix the docs').plan(), error);
    releases(refused().commit('Fix the docs\n\n[bump:minor]').plan(), '1.1.0');
    releases(refused().commit('Fix the docs\n\n[version:1.0.1]').plan(), '1.0.1');
});

test('until a release is made on a push to main, every HEAD names its version or holds the release', () => {
    const error =
        /^::error::until a version is released on a push to main, HEAD carries \[version:X\.Y\.Z\], or \[bump:none\] to hold the release: v1\.0\.0 was not, and main may hold changes past it$/m;
    // v1.0.0, released by hand from a publish workflow that ran on a published GitHub release.
    const byHand = () =>
        new History({ withScript: false })
            .commit('Publish on a release', { file: '.github/workflows/publish.yml' })
            .tag('v1.0.0')
            .commit('Rename the store option');
    const merged = (message) => {
        const h = byHand();
        h.branch('release').commit('Release on every merge', { file: '_dev_/release.sh' }).checkout('main');
        return h.merge('release', message);
    };
    // The merge that adds the workflow.
    fails(merged('Release on every merge').plan(), error);
    fails(merged('Release on every merge\n\n[bump:major]').plan(), error);
    assert.equal(merged('Release on every merge\n\n[bump:none]').plan().release, 'no');
    // A direct push of several commits, the first adding the script.
    fails(byHand().commit('Release on every merge', { file: '_dev_/release.sh' }).commit('Fix the docs').plan(), error);
    // A [bump:minor] merge after the adoption held, or its run failed: still nothing released on a push.
    fails(merged('Release on every merge\n\n[bump:none]').commit('Add moves\n\n[bump:minor]').plan(), error);
    fails(merged('Release on every merge\n\n[version:2.0.0]').commit('Fix the docs').plan(), error);
    // Named on HEAD, it releases, and the push after that release is versioned by its markers.
    const adopted = merged('Release on every merge\n\n[version:2.0.0]');
    releases(adopted.plan(), '2.0.0');
    releases(adopted.tag('v2.0.0').commit('Fix the docs').plan(), '2.0.1');
});

test("a pull request's dry run plans its merge from its title and description", () => {
    const h = released41();
    h.branch('feature').commit('Add moves').checkout('main');
    // What actions/checkout holds on a pull request: the branch merged into main.
    h.merge('feature', 'Merge abc123 into def456');
    const event = join(work, 'pull-request.json');
    const body = "### What's new\r\n\r\n- Moves.\r\n::error::not a command\r\n\r\n[version:4.2.0] [deploy_summary]";
    writeFileSync(event, JSON.stringify({ pull_request: { title: 'Release server message moves', body } }));
    const plan = h.plan(['--pull-request'], { GITHUB_EVENT_PATH: event });
    releases(plan, '4.2.0');
    assert.equal(plan.notes, "### What's new\n\n- Moves.\n::error::not a command\n");
    // The notes are printed between stop markers, so no line of them runs as a workflow command.
    const out = plan.stdout.split('\n');
    const start = out.findIndex((line) => line.startsWith('::stop-commands::'));
    const token = out[start]?.slice('::stop-commands::'.length);
    assert.match(token, /^[0-9a-f]{32}$/);
    const command = out.indexOf('::error::not a command');
    assert.ok(start < command && command < out.indexOf(`::${token}::`), plan.stdout);

    // A description with no marker leaves it to the branch's commits; a wrong one shows before the merge.
    writeFileSync(event, JSON.stringify({ pull_request: { title: 'Add moves', body: null } }));
    const plain = h.plan(['--pull-request'], { GITHUB_EVENT_PATH: event });
    releases(plain, '4.1.1');
    assert.equal(plain.notes, '- Add moves\n');
    writeFileSync(event, JSON.stringify({ pull_request: { title: 'Add moves', body: 'Moves.\n\n[bump:minro]' } }));
    fails(h.plan(['--pull-request'], { GITHUB_EVENT_PATH: event }), /^::error::\[bump:minro\] is no version marker/m);
});

// A pull request's description as GitHub's wrap breaks it: a line of 200 columns, a nested bullet
// longer than 72, and a sentence naming [bump:none] that the wrap leaves alone on a line.
const NAMES_NONE = 'The marker that holds a release back goes on a line of its own, as in [bump:none]';
const NAMES_MAJOR = 'A breaking change gets the marker on a line of its own, never in prose: [bump:major]';
const DESCRIPTION = [
    "### What's new",
    '',
    `- **Moves.** ${'A category move keeps every phrase it holds, and the catalog follows it. '.repeat(3).trim()}`,
    '  - A nested bullet that runs past seventy-two columns, which the wrap breaks and unindents.',
    '',
    NAMES_NONE,
    '',
    '[deploy_summary]',
].join('\n');
const NOTES = DESCRIPTION.replace('\n\n[deploy_summary]', '\n');

/** v4.1.0, then a branch with one commit merged as a pull request with the description. */
const mergedPullRequest = (description = DESCRIPTION) =>
    released41().branch('moves').commit('Add moves').checkout('main').mergePullRequest('moves', 'Release server message moves', description);

test("GitHub's wrap of the merge commit: the run reads the pull request's description as written", () => {
    // The vector holds what it says: the merge commit's body has the wrapped lines.
    const body = wrap(DESCRIPTION).split('\n');
    assert.ok(body.includes('[bump:none]'), body.join('\n'));
    assert.ok(DESCRIPTION.split('\n').some((line) => line.length >= 200));
    assert.ok(body.every((line) => line.length <= 72));

    const h = mergedPullRequest();
    const plan = h.plan();
    // The sentence's [bump:none] is no directive line of the description: a patch, with the notes whole.
    releases(plan, '4.1.1');
    assert.equal(plan.notes, NOTES);
    // Only HEAD is looked up: the branch's commit holds no directive line.
    assert.deepEqual(plan.log, [lookup(h.head), NPM_VERSIONS]);

    // The dry run reads the same description from the event, and gives the same.
    const event = join(work, 'wrap-event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { title: 'Release server message moves', body: DESCRIPTION } }));
    const dry = released41()
        .branch('moves')
        .commit('Add moves')
        .checkout('main')
        .merge('moves', 'Merge abc123 into def456')
        .plan(['--pull-request'], { GITHUB_EVENT_PATH: event });
    releases(dry, '4.1.1');
    assert.equal(dry.notes, NOTES);

    // An earlier merge since the last tag, under a HEAD with no version marker: the sentence's
    // [bump:major], alone on a line of the merge commit, gives a patch too.
    const earlier = released41().branch('rework').commit('Rework the client').checkout('main');
    earlier.mergePullRequest('rework', 'Rework the client', `The rework.\n\n${NAMES_MAJOR}\n\n[deploy_summary]`, { number: 8 });
    assert.ok(wrap(NAMES_MAJOR).split('\n').includes('[bump:major]'));
    const merge = earlier.head;
    earlier.commit('Fix the docs');
    const after = earlier.plan();
    releases(after, '4.1.1');
    assert.deepEqual(after.log, [lookup(merge), NPM_VERSIONS]);

    // GitHub writes CRLF line ends into a description typed in its editor: the notes hold none.
    const crlf = mergedPullRequest(DESCRIPTION.replace(/\n/g, '\r\n')).plan();
    releases(crlf, '4.1.1');
    assert.equal(crlf.notes, NOTES);
});

test("control: a run that reads the merge commit's body as it is fails the wrap vector", () => {
    const raw = join(work, 'release-raw-body.sh');
    const source = readFileSync(SCRIPT, 'utf8');
    const changed = source.replace('    if [ -n "$marks" ]; then\n        found=', '    if false; then\n        found=');
    assert.notEqual(changed, source);
    writeFileSync(raw, changed);
    const plan = mergedPullRequest().plan([], {}, raw);
    assert.equal(plan.release, 'no', plan.stdout);
});

test('a description edited after the merge fails the run on HEAD, and is read from its body on an earlier merge', () => {
    const edited = DESCRIPTION.replace('keeps every phrase', 'keeps each phrase');
    const h = mergedPullRequest();
    h.pulls[h.head][0].body = edited;
    const plan = h.plan();
    fails(
        plan,
        /^::error::the description of the pull request that merged HEAD was edited after the merge, so neither it nor the merge commit, which holds it wrapped, is the text merged: put the description back as it was merged, then re-run this run$/m
    );
    // Nothing read past HEAD: npm is never asked.
    assert.deepEqual(plan.log, [lookup(h.head)]);

    // An earlier merge, under a HEAD with no version marker, is read as its body: there the wrap left
    // the sentence's [bump:major] alone on a line, so it gives a major.
    const earlier = released41().branch('rework').commit('Rework the client').checkout('main');
    earlier.mergePullRequest('rework', 'Rework the client', `The rework.\n\n${NAMES_MAJOR}`, { number: 8 });
    earlier.pulls[earlier.head][0].body = `The rework, edited.\n\n${NAMES_MAJOR}`;
    releases(earlier.commit('Fix the docs').plan(), '5.0.0');

    // Changed in whitespace alone, so that a marker named in a sentence stands on a line of its own:
    // the description is read, its notes hold that line, and the marker doesn't count.
    const prose = DESCRIPTION.replace(NAMES_NONE, `${NAMES_NONE}\n\nWrite [bump:minor] in a sentence, and it is no marker.`);
    const spaced = prose.replace(' [bump:minor] ', '\n[bump:minor]\n');
    const moved = mergedPullRequest(prose);
    moved.pulls[moved.head][0].body = spaced;
    const read = moved.plan();
    releases(read, '4.1.1');
    assert.equal(read.notes, spaced.replace('\n\n[deploy_summary]', '\n'));
});

test('control: a run that reads the description without comparing it with the body fails the edited-description vector', () => {
    const trusting = join(work, 'release-no-comparison.sh');
    const source = readFileSync(SCRIPT, 'utf8');
    const changed = source.replace(/^( +)if \[ "\$\(printf '%s' "\$description" \| tr -d ' \\t\\r\\n'\)" = .*; then$/m, '$1if true; then');
    assert.notEqual(changed, source);
    writeFileSync(trusting, changed);
    const h = mergedPullRequest();
    h.pulls[h.head][0].body = DESCRIPTION.replace('keeps every phrase', 'keeps each phrase');
    releases(h.plan([], {}, trusting), '4.1.1');
});

test("a commit no pull request merged, and one on a pull request's branch, are read as their body", () => {
    // The branch's commit names [bump:major] on a line of its own; GitHub lists the pull request
    // for it too, merged as another commit, whose description has the same words in a sentence.
    const h = released41().branch('rework').commit('Rework the client\n\nThe client is new:\n[bump:major]\nand breaks every app.');
    const commit = h.head;
    h.checkout('main').mergePullRequest('rework', 'Rework the client', 'The client is new: [bump:major] and breaks every app.', { number: 9 });
    const merge = h.head;
    h.commit('Fix the docs');
    const plan = h.plan();
    releases(plan, '5.0.0');
    // The merge's body holds no directive line, so it is never looked up.
    assert.deepEqual(plan.log, [lookup(commit), NPM_VERSIONS]);
    assert.notEqual(merge, commit);
    // A pull request listed as merged as the commit, but not merged (an open one's test merge): its
    // description is never read.
    const open = released41().commit('Fix\n\nThe fix.\n[bump:minor]');
    open.pullRequest('The fix. [bump:minor]', { merged: false });
    releases(open.plan(), '4.2.0');
    // No pull request: the body.
    releases(released41().commit('Fix\n\n[bump:minor]').plan(), '4.2.0');
});

test('only a commit whose body holds a directive line is looked up; its subject line is read as it is', () => {
    const h = released41().commit('Add moves').commit('[bump:minor]').commit('Fix\n\nIn a sentence, [bump:major] is no marker.');
    const plan = h.plan();
    releases(plan, '4.2.0');
    assert.deepEqual(plan.log, [NPM_VERSIONS]);
    // A direct push whose subject is [bump:none] releases nothing, and looks nothing up.
    const held = released41().commit('[bump:none]').plan();
    assert.equal(held.code, 0, held.stdout);
    assert.equal(held.release, 'no');
    assert.deepEqual(held.log, []);
    // A subject line of one line: a marker on the next line, with no blank line between, is in the
    // body, and counts.
    releases(released41().commit('Add moves\n[bump:minor]').plan(), '4.2.0');
    // In the workflow, the repository is the run's own.
    const named = released41().commit('Add moves\n\n[bump:minor]');
    assert.deepEqual(named.plan([], { GITHUB_REPOSITORY: 'langsys/langsys-js-svelte' }).log, [
        `gh api repos/langsys/langsys-js-svelte/commits/${named.head}/pulls?per_page=100`,
        NPM_VERSIONS,
    ]);
});

test('a lookup that fails fails the run, wherever the commit is read, and the failure notice is still posted', () => {
    const head = mergedPullRequest().lookupFails();
    fails(head.plan(), /^::error::the pull request that merged HEAD could not be looked up$/m);
    // An earlier merge, read for the version.
    const earlier = released41().branch('rework').commit('Rework the client').checkout('main');
    earlier.mergePullRequest('rework', 'Rework the client', 'The rework.\n\n[bump:minor]', { number: 8 });
    const merge = earlier.head;
    earlier.lookupFails().commit('Fix the docs');
    fails(earlier.plan(), new RegExp(`^::error::the pull request that merged commit ${merge} could not be looked up$`, 'm'));
    // A commit read for the subject list.
    const listed = released41().commit('Tidy\n\n[skip changelog]').lookupFails().commit('Ship\n\n[version:4.2.0]');
    fails(listed.plan(), /could not be looked up$/m);
    // The failure notice: withholds nothing.
    const result = mergedPullRequest(`${DESCRIPTION}\n[bump:none]`).lookupFails().plan([], {}, SCRIPT, 'held');
    assert.equal(result.held, 'no');
    assert.match(result.stdout, /^::warning::the pull request that merged HEAD could not be looked up, so the failure is reported$/m);
});

test("held reads HEAD's pull request too: only its own [bump:none] line withholds the failure notice", () => {
    // The wrap's [bump:none], from a sentence: reported.
    assert.equal(mergedPullRequest().held(), 'no');
    assert.equal(mergedPullRequest(`${DESCRIPTION}\n[bump:none]`).held(), 'yes');
    // A description edited after the merge withholds nothing.
    const edited = mergedPullRequest(`${DESCRIPTION}\n[bump:none]`);
    edited.pulls[edited.head][0].body = `${DESCRIPTION.replace('keeps every phrase', 'keeps each phrase')}\n[bump:none]`;
    const result = edited.plan([], {}, SCRIPT, 'held');
    assert.equal(result.held, 'no');
    assert.match(result.stdout, /^::warning::the description of the pull request that merged HEAD was edited after the merge, so the failure is reported$/m);
});

test('a directive line inside a fenced code block counts', () => {
    releases(released41().commit('Add moves\n\nRun it as:\n\n```\n[bump:minor]\n```').plan(), '4.2.0');
});

test("the dry run fails a description whose directive line is longer than 72 characters, and reads earlier merges' pull requests", () => {
    const event = join(work, 'long-event.json');
    const dryRun = (body, h = released41().branch('moves').commit('Add moves').checkout('main').merge('moves', 'Merge abc123 into def456')) => {
        writeFileSync(event, JSON.stringify({ pull_request: { title: 'Add moves', body } }));
        return h.plan(['--pull-request'], { GITHUB_EVENT_PATH: event });
    };
    const long = '[deploy_summary]  [skip notification]  [notify]  [bump:minor]   [skip changelog]';
    assert.equal(long.length, 80);
    fails(
        dryRun(`Moves.\n\n${long}`),
        new RegExp(
            `^::error::a directive line of the description is 80 characters long, and GitHub writes the description into the merge commit wrapped at 72 columns, which splits it: ${long.replace(/[[\]]/g, '\\$&')}$`,
            'm'
        )
    );
    const fits = '[deploy_summary]   [skip notification]   [notify]   [bump:minor]        ';
    assert.equal(fits.length, 72);
    releases(dryRun(`Moves.\n\n${fits}`), '4.2.0');
    // A sentence longer than 72 columns is no directive line, and passes.
    releases(dryRun(`Moves. ${'A long sentence. '.repeat(10)}`), '4.1.1');

    // An earlier merge since the last tag is read through its pull request, as the merge's run will.
    const h = released41().branch('rework').commit('Rework the client').checkout('main');
    h.mergePullRequest('rework', 'Rework the client', `The rework.\n\n${NAMES_MAJOR}`, { number: 8 });
    const merge = h.head;
    h.branch('moves').commit('Add moves').checkout('main').merge('moves', 'Merge abc123 into def456');
    const dry = dryRun('Moves.', h);
    releases(dry, '4.1.1');
    assert.deepEqual(dry.log, [lookup(merge), NPM_VERSIONS]);
});

test('a re-run never publishes a version npm lacks below one it lists', () => {
    // v1.0.1 pushed by hand onto a commit after v1.1.0 was released from another.
    const h = new History().commit('Fix').tag('v1.0.0').commit('Add moves').tag('v1.1.0').commit('Fix the docs').tag('v1.0.1');
    const plan = h.plan([], { FAKE_NPM_LISTED: '1.0.0 1.1.0' });
    fails(plan, /^::error::v1\.0\.1 is on HEAD, and npm lacks 1\.0\.1 but lists 1\.1\.0: a re-run never publishes a version below one npm lists$/m);
    assert.deepEqual(plan.log, [NPM_VERSIONS]);
    // Listed: a re-run of what npm has, which publishes nothing.
    releases(h.plan([], { FAKE_NPM_LISTED: '1.0.0 1.0.1 1.1.0' }), '1.0.1');
    // Above every version npm lists: published.
    releases(new History().commit('Fix').tag('v1.0.0').commit('Fix the docs').tag('v1.0.1').plan([], { FAKE_NPM_LISTED: '1.0.0' }), '1.0.1');
    fails(h.plan([], { FAKE_NPM_DOWN: '1' }), /^::error::npm's versions of langsys-js-svelte could not be read$/m);
});

test("stamp writes the version into package.json and the skill's frontmatter, and nothing else", () => {
    const dir = mkdtempSync(join(work, 'stamp-'));
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'langsys-js-svelte', version: '0.0.0' }, null, 4)}\n`);
    mkdirSync(join(dir, 'skill'));
    const skill = (version) =>
        `---\nname: langsys-svelte\nmetadata:\n  package: langsys-js-svelte\n  version: ${version}\n---\n\n# Langsys Svelte\n\n  version: 0.0.0\n`;
    writeFileSync(join(dir, 'skill', 'SKILL.md'), skill('0.0.0'));
    const stamp = (version) => spawnSync('bash', [SCRIPT, 'stamp', version], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    const stamped = stamp('4.2.0');
    assert.equal(stamped.status, 0, stamped.stdout + stamped.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '4.2.0');
    assert.equal(readFileSync(join(dir, 'skill', 'SKILL.md'), 'utf8'), skill('4.2.0'));
    assert.equal(stamp('4.2').status, 1);
});

test('the CHANGELOG check covers the versions released by hand, up to 4.1.0, as CI runs it', () => {
    const h = new History().commit('Fix').tag('v1.0.0');
    writeFileSync(join(h.dir, 'CHANGELOG.md'), '## 1.0.0 - 2026-11-09\n\n- Fixed.\n');
    h.commit('Release on every merge').tag('v1.1.0');
    const check = (...args) => spawnSync('node', [join(ROOT, '_dev_', 'changelog-coverage.mjs'), h.dir, '--strict', ...args], { encoding: 'utf8' });
    // v1.1.0's notes are its GitHub release: through 1.0.0 every tag is documented.
    assert.equal(check('--through', '1.0.0').status, 0);
    assert.equal(check().status, 1);
    assert.equal(check('--through', 'v1').status, 1);
    assert.match(workflow('ci.yml'), /^ +- run: node _dev_\/changelog-coverage\.mjs \. --strict --through 4\.1\.0$/m);
});

/** Each job of a workflow: its header and its steps, as text. */
function jobs(text) {
    const lines = text.split('\n');
    const found = {};
    let name;
    for (const line of lines.slice(lines.indexOf('jobs:') + 1)) {
        const job = /^ {4}([\w-]+):\s*$/.exec(line);
        if (job) name = job[1];
        if (name) (found[name] ??= []).push(line);
    }
    return Object.fromEntries(
        Object.entries(found).map(([job, body]) => {
            const header = [];
            const steps = [];
            for (const line of body) {
                if (/^ {12}- /.test(line)) steps.push([line]);
                else if (steps.length) steps.at(-1).push(line);
                else header.push(line);
            }
            return [job, { header: header.join('\n'), steps: steps.map((step) => step.join('\n')) }];
        })
    );
}

const workflow = (file) => readFileSync(join(WORKFLOWS, file), 'utf8');
/** A workflow's `on:` block. */
const triggers = (text) => text.slice(text.indexOf('\non:\n'), text.search(/\n(concurrency|jobs|permissions|env):\n/));

test('publish.yml releases each push to main after the CI it calls, one run at a time, and nothing else publishes', () => {
    const publish = workflow('publish.yml');
    assert.match(triggers(publish), /^ {4}push:\n {8}branches: \[main\]$/m);
    assert.match(triggers(publish), /^ {4}pull_request:\n {8}types: \[opened, edited, synchronize, reopened\]$/m);
    for (const file of readdirSync(WORKFLOWS)) {
        assert.doesNotMatch(triggers(workflow(file)), /^ {4}release:|^ +tags:/m, `${file} runs on a release or a tag`);
    }

    const all = jobs(publish);
    const { ci, release, 'release-dry-run': dry } = all;
    assert.match(ci.header, /^ {8}if: github\.event_name == 'push'$/m);
    assert.match(ci.header, /^ {8}uses: \.\/\.github\/workflows\/ci\.yml$/m);
    assert.match(release.header, /^ {8}needs: ci$/m);
    assert.match(release.header, /^ {8}if: github\.event_name == 'push'$/m);
    assert.match(release.header, /^ {8}environment: npm-publish$/m);
    assert.match(release.header, /^ {12}contents: write$/m);
    assert.match(release.header, /^ {12}id-token: write$/m);

    // Push runs wait in one queue, each whole run with its CI, so merges release in the order they
    // reached main; every other run has a group of its own. The queue never cancels a run, and
    // GitHub refuses cancel-in-progress beside it. No job has a group of its own.
    assert.match(publish, /^concurrency:\n {4}group: \$\{\{ github\.event_name == 'push' && 'release' \|\| github\.run_id \}\}\n {4}queue: max$/m);
    assert.doesNotMatch(publish, /cancel-in-progress/);
    for (const [name, job] of Object.entries(all)) {
        assert.doesNotMatch(`${job.header}\n${job.steps.join('\n')}`, /concurrency/, name);
    }

    // In order: every tag fetched, the plan, the build with the version stamped, the publish with the
    // tag and release after it, then the post.
    const at = (pattern) => release.steps.findIndex((step) => pattern.test(step));
    const order = [
        at(/^ +fetch-depth: 0$/m),
        at(/run: bash _dev_\/release\.sh plan$/m),
        at(/run: npm ci$/m),
        at(/run: bash _dev_\/release\.sh stamp "\$VERSION"$/m),
        at(/run: npm run package$/m),
        at(/run: node _dev_\/skill-gate\.mjs$/m),
        at(/run: bash _dev_\/release\.sh publish "\$VERSION" "\$SUMMARY"$/m),
        at(/run: bash _dev_\/announce-release\.sh "\$TAG"$/m),
    ];
    assert.deepEqual(order, [0, 3, 4, 5, 6, 7, 8, 9], release.steps.join('\n---\n'));
    for (const step of release.steps.slice(4, 9))
        assert.match(step, /^ +- if: steps\.plan\.outputs\.release == 'yes'$|^ +if: steps\.plan\.outputs\.release == 'yes'$/m, step);
    assert.match(release.steps[8], /^ +GH_TOKEN: \$\{\{ github\.token \}\}$/m);

    assert.match(dry.header, /^ {8}if: github\.event_name == 'pull_request'$/m);
    assert.doesNotMatch(dry.header, /environment:|id-token|contents: write/);
    assert.match(dry.steps[0], /^ +fetch-depth: 0$/m);
    assert.match(dry.steps.at(-1), /run: bash _dev_\/release\.sh plan --pull-request$/m);

    // Every job that reads a commit through its pull request may read pull requests, and hands gh
    // the workflow's token on the step that reads it: a lookup refused fails the run.
    const reading = Object.entries(all).filter(([, job]) => job.steps.some((step) => /run: bash _dev_\/release\.sh (plan|held)\b/.test(step)));
    assert.deepEqual(reading.map(([name]) => name).sort(), ['release', 'release-dry-run', 'report-failure']);
    for (const [name, job] of reading) {
        assert.match(job.header, /^ {8}permissions:\n(?: {12}.*\n)*? {12}pull-requests: read$/m, name);
        const step = job.steps.find((step) => /run: bash _dev_\/release\.sh (plan|held)\b/.test(step));
        assert.match(step, /^ +GH_TOKEN: \$\{\{ github\.token \}\}$/m, `${name}: ${step}`);
    }

    // A manual run runs dry runs only: every job that publishes or tags runs on a push alone.
    for (const [name, job] of Object.entries(all)) {
        const text = `${job.header}\n${job.steps.join('\n')}`;
        if (/release\.sh publish|npm publish|id-token: write|contents: write/.test(text)) {
            assert.match(job.header, /^ {8}if: github\.event_name == 'push'$/m, name);
        }
    }

    // CI runs once on a merge: called from here, and not also on its own push to main.
    const ci_ = triggers(workflow('ci.yml'));
    assert.match(ci_, /^ {4}push:\n {8}branches-ignore: \[main\]$/m);
    assert.match(ci_, /^ {4}pull_request:$/m);
    assert.match(ci_, /^ {4}workflow_call:$/m);
    assert.doesNotMatch(ci_, /branches: \[main\]/);

    // The release test reads no setting and calls no API, so CI hands it no token.
    const step = workflow('ci.yml').match(/^ {12}- run: node --test _dev_\/release\.test\.mjs\n(?: {14}.*\n)*/m);
    assert.ok(step, 'the release test runs in CI');
    assert.doesNotMatch(step[0], /TOKEN|secrets\./);
});

test('no workflow hands a commit message, a description or release notes to a step through an expression', () => {
    for (const file of readdirSync(WORKFLOWS)) {
        assert.doesNotMatch(
            workflow(file),
            /github\.event\.(head_commit\.message|commits|pull_request\.body|release\.body)/,
            `${file} reads a message or notes through an expression: they reach a step's env or run, and their size and text break it`
        );
    }
});

/** The repository as `gh api` shows it. */
function github(path) {
    const result = spawnSync('gh', ['api', path], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, `gh could not read ${path}: ${(result.stderr || result.error?.message || '').trim()}`);
    return JSON.parse(result.stdout);
}

const SETTINGS = process.env.CHECK_GITHUB_SETTINGS === '1' ? {} : { skip: 'reads GitHub: run once per repository, as an admin, with CHECK_GITHUB_SETTINGS=1' };

test('merges are merge commits only, carrying the pull request’s title and description', SETTINGS, () => {
    const repo = github(`repos/${REPO}`);
    // GitHub leaves these fields out for a reader not allowed to change them, which fails here.
    assert.deepEqual(
        {
            allow_merge_commit: repo.allow_merge_commit,
            allow_squash_merge: repo.allow_squash_merge,
            allow_rebase_merge: repo.allow_rebase_merge,
            merge_commit_title: repo.merge_commit_title,
            merge_commit_message: repo.merge_commit_message,
        },
        { allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false, merge_commit_title: 'PR_TITLE', merge_commit_message: 'PR_BODY' }
    );
});

test('the npm-publish environment lets a run on main publish', SETTINGS, () => {
    const { deployment_branch_policy: rule } = github(`repos/${REPO}/environments/npm-publish`);
    // No rule: every branch may deploy.
    if (rule === null) return;
    if (rule.protected_branches) {
        assert.equal(github(`repos/${REPO}/branches/main`).protected, true, 'only protected branches may deploy, and main is not one');
        return;
    }
    const { branch_policies: policies } = github(`repos/${REPO}/environments/npm-publish/deployment-branch-policies`);
    assert.ok(
        policies.some((policy) => (policy.type ?? 'branch') === 'branch' && ['main', '*', '**'].includes(policy.name)),
        JSON.stringify(policies)
    );
});
