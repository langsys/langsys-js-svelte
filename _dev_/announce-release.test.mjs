/**
 * _dev_/announce-release.sh, the Langsys Logs post publish.yml makes once a release is on npm (spec
 * REL-1): run as the workflow runs it, for a tag whose release a stand-in for `gh` serves, against a
 * stand-in for Mattermost's API that accepts only the post the rule describes, with a stand-in for
 * `npm` and recorders in front of `curl` and `jq` on the PATH; and the two workflows' wiring of it. `node --test
 * _dev_/announce-release.test.mjs` (CI's check job, on Linux); needs bash, jq, curl and npm, no
 * network.
 *
 * The step runs only in a real release, where a failed post is a warning nobody is waiting for, so
 * these cases stand in for that run: the message Mattermost receives, laid out as the Langsys API's
 * deploy notice, with the run's duration read from a stand-in run, notes no character of which can
 * break the payload or the shell or notify the channel, the cut at 3,000 code points, a release body
 * larger than Linux lets one variable or argument be and bodies a regular expression would take
 * seconds over, the bounded wait for npm and the bounded post, the notice of a failed release, a
 * release never failed by the post, secrets read without the whitespace a paste leaves around them, no secret
 * printed, on curl's command line or in the environment of a program that has no use for it, and the
 * dry run.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const commonmark = require('commonmark');
// lib/marked.js of mattermost/marked at 467bc9e99fc75d69424188dfbea7fe0409a9fc15, the commit Mattermost's
// webapp pins (webapp/channels/package.json), byte for byte, with its LICENSE beside it. It is not on
// npm, and an npm dependency would fetch it from GitHub in every `npm ci`, the publish's included.
const markedFork = require('./vendor/mattermost-marked/marked.cjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, '_dev_', 'announce-release.sh');
const PACKAGE = 'langsys-js-svelte';
const REPO = 'langsys/langsys-js-svelte';
const TOKEN = 'b0t-t0ken-that-must-never-be-printed';
const CHANNEL = 'chan9z8y7x6w5v4u3t2s1r0q';
const NOTES = "Requires `langsys-js-typescript` 0.7.4.\n\n### What's new\n\n- **Server messages move.**\n";
// GitHub's largest release body, 125,000 characters: 250,000 bytes, over the 128 KiB Linux, CI's runner,
// allows one environment variable or one argument, so notes passed through either fail there.
const LARGE = 'ü'.repeat(125_000);
const ZWSP = '\u200b';
const SECRET_NAMES = ['MATTERMOST_BASE_URL', 'MATTERMOST_BOT_TOKEN', 'MATTERMOST_BOT_CHANNEL_ID'];

/**
 * Mattermost: 201 only to POST /api/v4/posts with the bot's bearer token, a JSON content type and a
 * body of exactly channel_id and message, else 400; `forced` overrides the answer. It keeps every
 * request, and how often npm had been asked for the version by then.
 */
let server;
let baseUrl;
let forced = null;
const received = [];
let npmLog;
let curlLog;
let envLog;
let work;
let bin;
let hang;
let hangPort;
const hangSockets = new Set();

const lines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean);

function accepted(req, body) {
    if (req.method !== 'POST' || req.url !== '/api/v4/posts') return false;
    if (req.headers.authorization !== `Bearer ${TOKEN}` || req.headers['content-type'] !== 'application/json') return false;
    try {
        const post = JSON.parse(body);
        return Object.keys(post).sort().join() === 'channel_id,message' && post.channel_id === CHANNEL && typeof post.message === 'string';
    } catch {
        return false;
    }
}

before(async () => {
    server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
            const ok = accepted(req, body);
            received.push({ ok, url: req.url, body, npmBefore: lines(npmLog).length });
            res.writeHead(forced ?? (ok ? 201 : 400), { 'Content-Type': 'application/json' }).end('{}');
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v4`;

    // A registry, or a Mattermost, that accepts the connection and never answers.
    hang = createTcpServer((socket) => {
        hangSockets.add(socket);
        socket.on('close', () => hangSockets.delete(socket));
    });
    await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
    hangPort = hang.address().port;

    work = mkdtempSync(join(tmpdir(), 'announce-'));
    bin = join(work, 'bin');
    const real = (name) => execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
    // Each stand-in and recorder logs which MATTERMOST_* variables its environment holds.
    const secretsSeen = (name) => `printf '%s %s\\n' ${name} "$(compgen -e | grep '^MATTERMOST_' | tr '\\n' ' ')" >> "$FAKE_ENV_LOG"`;
    // npm: each call logged; the real npm when REAL_NPM is set. Otherwise it answers only the read the
    // rule names, without the user config, for the release's version (FAKE_NPM_VERSION), as npm does
    // once it lists the version: after being asked FAKE_NPM_AFTER times ("never": not at all).
    stub(
        'npm',
        `printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
${secretsSeen('npm')}
[ -n "$REAL_NPM" ] && exec "${real('npm')}" "$@"
if [ "$*" != "view ${PACKAGE}@$FAKE_NPM_VERSION version --prefer-online --fetch-retries=0 --fetch-timeout=20000 --registry=https://registry.npmjs.org/" ] ||
    [ "$NPM_CONFIG_USERCONFIG" != /dev/null ]; then
    echo "npm error 404" >&2; exit 1
fi
n=$(wc -l < "$FAKE_NPM_LOG")
if [ "$FAKE_NPM_AFTER" != never ] && [ "$n" -gt "$FAKE_NPM_AFTER" ]; then echo "$FAKE_NPM_VERSION"; exit 0; fi
echo "npm error 404" >&2; exit 1`
    );
    // gh: releases of ${REPO} in the REST shape. The latest is v4.1.0; v5.0.0's body is GitHub's
    // largest; v4.3.0's notes hold workflow commands; v4.0.9 is a tag with no release. A run reads as
    // started at FAKE_RUN_STARTED, when that is set.
    const release = (tag, body) => ({
        tag_name: tag,
        body,
        prerelease: false,
        html_url: `https://github.com/${REPO}/releases/tag/${tag}`,
    });
    const releases = {
        latest: release('v4.1.0', 'Category moves.\n'),
        'tags/v4.1.0': release('v4.1.0', 'Category moves.\n'),
        'tags/v5.0.0': release('v5.0.0', LARGE),
        'tags/v4.3.0': release('v4.3.0', '::error::x\n::add-mask::y'),
    };
    for (const [path, value] of Object.entries(releases)) {
        writeFileSync(join(work, `${path.replace('/', '-')}.json`), JSON.stringify(value));
    }
    stub(
        'gh',
        `printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
${secretsSeen('gh')}
case "$*" in
    "repo view --json nameWithOwner --jq .nameWithOwner") echo "${REPO}" ;;
    "api repos/${REPO}/releases/latest") cat "${join(work, 'latest.json')}" ;;
    "api repos/${REPO}/releases/tags/"*)
        file="${work}/tags-\${2##*/}.json"
        [ -f "$file" ] && cat "$file" || { echo "HTTP 404" >&2; exit 1; } ;;
    "api repos/${REPO}/git/ref/tags/v4.0.9") echo '{"ref":"refs/tags/v4.0.9"}' ;;
    "api repos/${REPO}/actions/runs/"*)
        [ -n "\${FAKE_RUN_STARTED:-}" ] || { echo "HTTP 404" >&2; exit 1; }
        printf '{"id":%s,"status":"in_progress","run_started_at":"%s"}\\n' "\${2##*/}" "$FAKE_RUN_STARTED" ;;
    *) echo "HTTP 404" >&2; exit 1 ;;
esac`
    );
    // curl and jq: the real ones, curl's command line recorded.
    stub('curl', `printf '%s\\n' "$*" >> "$FAKE_CURL_LOG"\n${secretsSeen('curl')}\nexec "${real('curl')}" "$@"`);
    stub('jq', `${secretsSeen('jq')}\nexec "${real('jq')}" "$@"`);
});

after(() => {
    server.close();
    // A connection a killed run left open would keep this process alive.
    for (const socket of hangSockets) socket.destroy();
    hang.close();
    rmSync(work, { recursive: true });
});

function stub(name, body) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
}

/** A release of ${REPO}, as the stand-in gh serves it in GitHub's REST shape. */
function released(release) {
    const value = { tag_name: 'v4.2.0', prerelease: false, body: NOTES, ...release };
    value.html_url = `https://github.com/${REPO}/releases/tag/${value.tag_name}`;
    writeFileSync(join(work, `tags-${value.tag_name}.json`), JSON.stringify(value));
    return value.tag_name;
}

/**
 * Runs the script as the workflow step does: PATH, the step's env, and the runner's own variables. A
 * run still going after RUN_LIMIT_MS is killed, and its code is 'killed', so a broken time bound
 * fails its test rather than holding CI until the job's own limit.
 */
const RUN_LIMIT_MS = 60_000;
function run(env, args = []) {
    const id = Math.random().toString(36).slice(2);
    npmLog = join(work, `npm-${id}.log`);
    curlLog = join(work, `curl-${id}.log`);
    envLog = join(work, `env-${id}.log`);
    const ghLog = join(work, `gh-${id}.log`);
    for (const log of [npmLog, curlLog, envLog, ghLog]) writeFileSync(log, '');
    const full = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        GITHUB_REPOSITORY: REPO,
        NPM_WAIT_SECONDS: '5',
        NPM_POLL_SECONDS: '0.1',
        FAKE_NPM_AFTER: '0',
        FAKE_NPM_LOG: npmLog,
        FAKE_CURL_LOG: curlLog,
        FAKE_ENV_LOG: envLog,
        FAKE_GH_LOG: ghLog,
        ...env,
    };
    for (const key of Object.keys(full)) if (full[key] === undefined) delete full[key];
    return new Promise((resolve) => {
        const started = Date.now();
        const options = { cwd: ROOT, env: full, maxBuffer: 1 << 24, timeout: RUN_LIMIT_MS, killSignal: 'SIGKILL' };
        execFile('bash', [SCRIPT, ...args], options, (error, stdout, stderr) =>
            resolve({
                code: error ? (error.killed ? 'killed' : error.code) : 0,
                stdout,
                stderr,
                ms: Date.now() - started,
                npm: lines(npmLog),
                curl: lines(curlLog),
                env: lines(envLog),
                gh: lines(ghLog),
            })
        );
    });
}

const RUN = { GITHUB_RUN_ID: '12345678' };
/** run_started_at for a run started the given seconds ago, as GitHub writes it. */
const startedAgo = (seconds) => new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

const SECRETS = () => ({
    MATTERMOST_BASE_URL: baseUrl,
    MATTERMOST_BOT_TOKEN: TOKEN,
    MATTERMOST_BOT_CHANNEL_ID: CHANNEL,
});

/** The step's run for a release made by this test, with the secrets publish.yml hands it. */
async function post(release, env = {}, args) {
    received.length = 0;
    const tag = released(release);
    const result = await run({ ...SECRETS(), FAKE_NPM_VERSION: tag.replace(/^v/, ''), ...env }, args ?? [tag]);
    return { ...result, posts: received.slice() };
}

/** The message of the one post, which the stand-in accepted, made without a warning. */
function message(result) {
    assert.equal(result.posts.length, 1, result.stdout);
    assert.equal(result.posts[0].ok, true, result.posts[0].body);
    assert.doesNotMatch(result.stdout, /::warning::/);
    return JSON.parse(result.posts[0].body).message;
}

/**
 * Mattermost renders a post with its fork of marked on the web and desktop, and with its fork of
 * commonmark.js, which reads blocks as CommonMark does, in the mobile apps. A cut can leave a block
 * open, which the two read differently, so a cut post is checked in both: which of them render the
 * post's two links as links rather than as code.
 */
const RENDERERS = {
    'marked fork': (markdown) => markedFork(markdown),
    commonmark: (markdown) => new commonmark.HtmlRenderer().render(new commonmark.Parser().parse(markdown)),
};
const BOTH = Object.keys(RENDERERS);
function linkedBy(post) {
    const links = [`https://www.npmjs.com/package/${PACKAGE}/v/4.2.0`, `https://github.com/${REPO}/releases/tag/v4.2.0`];
    return BOTH.filter((name) => {
        const html = RENDERERS[name](post);
        return links.every((href) => html.includes(`<a href="${href}">`));
    });
}

/**
 * The message, laid out as the Langsys API's deploy notice: the heading, the facts, then a blank line,
 * "**Changes:**" and the notes, if any. The Duration line only for a run whose start was read.
 */
function expected(version, notes, { tag = `v${version}`, duration } = {}) {
    return (
        `##### ${PACKAGE} - :rocket: Release v${version} successful\n` +
        `\`Version\` ${version}\n` +
        `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/${version})\n` +
        `\`Release notes\` [GitHub](https://github.com/${REPO}/releases/tag/${tag})` +
        (duration === undefined ? '' : `\n\`Duration\` ${duration}s`) +
        (notes ? `\n\n**Changes:**\n${notes}` : '')
    );
}

/**
 * Nothing the run printed, nor curl's command line, holds a secret's value or the host; and no process
 * the script started had a secret in its environment, but jq the channel it puts in the payload.
 */
function keepsSecrets(result) {
    const shown = `${result.stdout}${result.stderr}`;
    const argv = result.curl.join('\n');
    for (const value of [TOKEN, CHANNEL, baseUrl, '127.0.0.1']) {
        assert.equal(shown.includes(value), false, value);
        assert.equal(argv.includes(value), false, `${value} is on curl’s command line`);
    }
    assert.ok(
        result.env.some((line) => line.startsWith('curl ')),
        'curl ran'
    );
    for (const line of result.env) {
        const [name, ...seen] = line.trim().split(' ');
        assert.deepEqual(seen, name === 'jq' && seen.length ? ['MATTERMOST_BOT_CHANNEL_ID'] : [], line);
    }
}

test('posts the release to Mattermost as the bot, once npm lists it', async () => {
    const result = await post({});
    assert.equal(result.code, 0);
    assert.equal(message(result), expected('4.2.0', "Requires `langsys-js-typescript` 0.7.4.\n\n### What's new\n\n- **Server messages move.**"));
    assert.equal(result.posts[0].url, '/api/v4/posts');
    assert.equal(JSON.parse(result.posts[0].body).channel_id, CHANNEL);
    assert.match(result.stdout, /^Posted langsys-js-svelte 4\.2\.0 to Langsys Logs\.$/m);
    assert.deepEqual(result.gh, [`api repos/${REPO}/releases/tags/v4.2.0`]);
    assert.deepEqual(result.npm, [
        'view langsys-js-svelte@4.2.0 version --prefer-online --fetch-retries=0 --fetch-timeout=20000 --registry=https://registry.npmjs.org/',
    ]);
    keepsSecrets(result);
});

/** The seconds a post's Duration line gives, held to the run's start and how long the run took. */
function duration(sent, ago, result) {
    const seconds = Number(/\n`Duration` (\d+)s(?:\n|$)/.exec(sent)?.[1]);
    assert.ok(seconds >= ago && seconds <= ago + Math.ceil(result.ms / 1000) + 1, `${seconds}s for a run started ${ago}s before a ${result.ms} ms post`);
    return seconds;
}

test("the Duration line gives the whole seconds since the run's start, and is left out when that can't be read", async () => {
    const timed = await post({}, { ...RUN, FAKE_RUN_STARTED: startedAgo(95) });
    const sent = message(timed);
    assert.equal(sent, expected('4.2.0', NOTES.trimEnd(), { duration: duration(sent, 95, timed) }));
    assert.deepEqual(timed.gh, [`api repos/${REPO}/releases/tags/v4.2.0`, `api repos/${REPO}/actions/runs/12345678`]);
    keepsSecrets(timed);
    // GitHub can't find the run: posted without the line.
    const unread = await post({}, RUN);
    assert.equal(message(unread), expected('4.2.0', NOTES.trimEnd()));
    assert.deepEqual(unread.gh, [`api repos/${REPO}/releases/tags/v4.2.0`, `api repos/${REPO}/actions/runs/12345678`]);
    // A failure notice, with and without its version.
    const failed = await report(['release', 'v4.2.0'], { FAKE_RUN_STARTED: startedAgo(200) });
    const notice = message(failed);
    assert.equal(notice, failure('4.2.0', 'release', { duration: duration(notice, 200, failed) }));
    const early = message(await report(['ci'], { FAKE_RUN_STARTED: startedAgo(40) }));
    assert.match(early, /^##### langsys-js-svelte - :rotating_light: Release failed\n`Failed at` ci\n`Run` .*\n`Duration` \d+s$/);
    // A dry run reads its own run's start; outside GitHub, with no run, it reads none.
    const dryTimed = await run({ ...FLAGS, ...RUN, FAKE_RUN_STARTED: startedAgo(12) }, ['--dry-run', 'v4.1.0']);
    const shown = dry(dryTimed.stdout).post.message;
    assert.equal(shown, expected('4.1.0', 'Category moves.', { duration: duration(shown, 12, dryTimed) }));
    const local = await run({ ...FLAGS, FAKE_RUN_STARTED: startedAgo(12) }, ['--dry-run', 'v4.1.0']);
    assert.equal(dry(local.stdout).post.message, expected('4.1.0', 'Category moves.'));
    assert.deepEqual(local.gh, [`api repos/${REPO}/releases/tags/v4.1.0`]);
});

test('control: the stand-in refuses a post the rule does not describe', async () => {
    const send = (init) => fetch(`${baseUrl}/posts`, init).then((res) => res.status);
    const good = { channel_id: CHANNEL, message: 'x' };
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    assert.equal(await send({ method: 'POST', headers, body: JSON.stringify(good) }), 201);
    assert.equal(await send({ method: 'POST', headers, body: JSON.stringify({ ...good, text: 'x' }) }), 400);
    assert.equal(await send({ method: 'POST', headers: { ...headers, Authorization: 'Bearer no' }, body: JSON.stringify(good) }), 400);
    assert.equal(await send({ method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: JSON.stringify(good) }), 400);
});

test('the base URL may end in a slash', async () => {
    assert.equal(message(await post({}, { MATTERMOST_BASE_URL: `${baseUrl}/` })), expected('4.2.0', NOTES.trimEnd()));
});

test("the message is the version's, whatever GitHub's pre-release flag says", async () => {
    const flagged = await post({ prerelease: true, body: 'Flagged.' });
    assert.equal(message(flagged), expected('4.2.0', 'Flagged.'));
});

test('notes reach the channel as written, whatever characters they hold', async () => {
    const marker = join(work, 'ran');
    const notes = `"quoted" 'single' \`tick\` $(touch ${marker}) \${HOME} back\\slash %s %n {"text": "x"} ü 🎉`;
    const result = await post({ body: `${notes}\r\nsecond\rline\r\n\r\n  \n` });
    assert.equal(message(result), expected('4.2.0', `${notes}\nsecondline`));
    assert.equal(existsSync(marker), false, 'the notes ran as a command');
    // Control: the same notes pasted into JSON by hand do not parse.
    assert.throws(() => JSON.parse(`{"message": "${notes}"}`));
});

/**
 * The text Mattermost's server looks for mentions in (getExplicitMentions in
 * server/channels/app/notification.go): the post parsed as Markdown, character references decoded,
 * neighbouring text pieces joined, and a zero-width space ending a word; and whether it holds one
 * that notifies the whole channel.
 */
function notifiesChannel(post) {
    const walker = new commonmark.Parser().parse(post).walker();
    const texts = [];
    let joined = '';
    for (let step = walker.next(); step; step = walker.next()) {
        if (!step.entering) continue;
        if (step.node.type === 'text') {
            joined += step.node.literal;
        } else if (joined) {
            texts.push(joined);
            joined = '';
        }
    }
    texts.push(joined);
    return texts.some((text) => /@(all|channel|here)/i.test(text));
}

test('@all, @channel and @here in any case cannot notify the channel; other @-words stay', async () => {
    const notes = '@channel @Here @ALL: @Channel: @allison @heresy @babel/core @sveltejs/kit';
    const sent = message(await post({ body: notes }));
    const z = `@${ZWSP}`;
    assert.equal(sent, expected('4.2.0', `${z}channel ${z}Here ${z}ALL: ${z}Channel: ${z}allison ${z}heresy @babel/core @sveltejs/kit`));
    assert.equal(notifiesChannel(sent), false);
    // Control: the notes as written notify it.
    assert.equal(notifiesChannel(expected('4.2.0', notes)), true);
});

test('nor can they with the @ or a letter written as an HTML character reference', async () => {
    const cases = [
        ['&#64;channel', `&#64;${ZWSP}channel`],
        ['&#x40;Here', `&#x40;${ZWSP}Here`],
        ['&#x040;here', `&#x040;${ZWSP}here`],
        ['&#X0040;ALL:', `&#X0040;${ZWSP}ALL:`],
        ['&commat;all', `&commat;${ZWSP}all`],
        ['@&#99;hannel', `@${ZWSP}&#99;hannel`],
        ['@c&#X68;annel', `@${ZWSP}c&#X68;annel`],
        ['&#0064;&#104;ere', `&#0064;${ZWSP}&#104;ere`],
    ];
    for (const [notes, guarded] of cases) {
        const sent = message(await post({ body: notes }));
        assert.equal(sent, expected('4.2.0', guarded), notes);
        assert.equal(notifiesChannel(sent), false, notes);
        // Control: the notes as written notify it.
        assert.equal(notifiesChannel(expected('4.2.0', notes)), true, notes);
    }
    // Other @ words, and a reference without its `;`, which Mattermost leaves as plain text, are left
    // as written: as written they notify no one.
    const other = '&#64;babel/core &amp;all &#64;channe &#64channel @&#99hannel';
    assert.equal(message(await post({ body: other })), expected('4.2.0', other));
    assert.equal(notifiesChannel(expected('4.2.0', other)), false);
    // A reference longer than the eight digits the server reads is quieted all the same.
    const long = '&#0000000064;channel';
    assert.equal(message(await post({ body: long })), expected('4.2.0', `&#0000000064;${ZWSP}channel`));
});

test('empty notes leave the post ending at its last fact, with no Changes line', async () => {
    for (const body of ['', null, '\r\n\n  \n']) {
        const sent = message(await post({ body }));
        assert.equal(sent, expected('4.2.0', ''), JSON.stringify(body));
        assert.ok(sent.endsWith('/releases/tag/v4.2.0)'), sent);
    }
    // With the run's start read, it ends at the Duration line.
    const timed = message(await post({ body: '' }, { ...RUN, FAKE_RUN_STARTED: startedAgo(30) }));
    assert.match(timed, /\n`Duration` \d+s$/);
});

test('notes over 3,000 code points are cut at 3,000 with …', async () => {
    const notes = 'ü🎉x'.repeat(1200); // 3,600 code points, 4,800 UTF-16 units, 8,400 bytes
    const cut = [...notes].slice(0, 3000).join('') + '…';
    assert.equal(message(await post({ body: notes })), expected('4.2.0', cut));
    const exact = 'a'.repeat(3000);
    assert.equal(message(await post({ body: exact })), expected('4.2.0', exact));
    // A cut on whitespace does not leave the … on a line of its own.
    const onSpace = 'a'.repeat(2998) + '\n\nbbbb';
    assert.equal(message(await post({ body: onSpace })), expected('4.2.0', 'a'.repeat(2998) + '…'));
});

test('a cut leaves the links above the notes rendering as links, whatever block it leaves open', async () => {
    // Nothing is appended: a block the cut leaves open runs to the end of the post, below the links.
    const cases = [
        ['inside a fenced code block', 'Intro.\n\n```ts\n' + 'x'.repeat(3100) + '\n```\n'],
        ['inside a fence under a list item', '- Item:\n\n  ```ts\n  ' + 'x'.repeat(3100) + '\n  ```\n'],
        ['inside a fence on a list item’s marker line', '- ```bash\n  ' + 'x'.repeat(3100) + '\n  ```\n'],
        ['inside a list item’s paragraph', '- Item ' + 'word '.repeat(700) + '\n- Next\n'],
    ];
    for (const [where, body] of cases) {
        const notes = [...body].slice(0, 3000).join('').trimEnd() + '…';
        const sent = message(await post({ body }));
        assert.equal(sent, expected('4.2.0', notes), where);
        assert.ok(sent.endsWith('…'), where);
        assert.deepEqual(linkedBy(sent), BOTH, where);
    }
    // Control: the same post with the Registry and Release notes lines below the notes, which a fence
    // at the margin the cut leaves open then holds in CommonMark: cut inside it, or just after its
    // closing fence, which the … turns into a line that closes nothing. (marked shows a fence left open
    // at the end of a post as plain text; in a list item, the margin links end the item and its block
    // wherever they stand.)
    const fence = 'Intro.\n\n```ts\ncode\n```';
    const afterFence = 'x'.repeat(3000 - fence.length) + fence + '\n\nMore. ' + 'y'.repeat(200);
    const sentAfterFence = message(await post({ body: afterFence }));
    assert.ok(sentAfterFence.endsWith('```…'));
    assert.deepEqual(linkedBy(sentAfterFence), BOTH);
    const facts = expected('4.2.0', '').split('\n');
    const links = facts.filter((line) => /^`(Registry|Release notes)` /.test(line));
    assert.equal(links.length, 2);
    const above = facts.filter((line) => !links.includes(line)).join('\n');
    for (const body of [cases[0][1], afterFence]) {
        const notes = [...body].slice(0, 3000).join('') + '…';
        assert.deepEqual(linkedBy(`${above}\n\n**Changes:**\n${notes}\n\n${links.join('\n')}`), ['marked fork'], body.slice(-40));
    }
});

test('the marked fork the post is rendered with is the one Mattermost pins, byte for byte', () => {
    const file = readFileSync(join(ROOT, '_dev_', 'vendor', 'mattermost-marked', 'marked.cjs'));
    assert.equal(createHash('sha256').update(file).digest('hex'), '7a7e73ca0aad7145c2c38ff4d02ae431c264221f6fa1771dfa662f125e60789c');
    assert.match(readFileSync(join(ROOT, '_dev_', 'vendor', 'mattermost-marked', 'LICENSE'), 'utf8'), /^Copyright \(c\) 2011-2014, Christopher Jeffrey/);
});

test("a 125,000-character body, GitHub's largest, is posted in seconds", async () => {
    const result = await post({ body: LARGE });
    assert.equal(result.code, 0);
    assert.equal(message(result), expected('4.2.0', 'ü'.repeat(3000) + '…'));
    assert.ok(result.ms < 5000, `${result.ms} ms`);
});

test('bodies a regular expression takes quadratic time over are cleaned in linear time', async () => {
    // An end-anchored trim over 90,000 characters of whitespace-ended lines took 13 s in jq 1.7, CR
    // removal by regex over CRLF lines grows the same way, and the mention check over 25,000 @all
    // took 23 s; each takes well under a second here, as only the cut meets a regular expression.
    // The first 3,000 characters below are all whitespace, so the cut keeps nothing but the …
    const spaced = await post({ body: '   \n'.repeat(22_500) + 'text' });
    assert.equal(message(spaced), expected('4.2.0', '…'));
    assert.ok(spaced.ms < 5000, `${spaced.ms} ms`);
    const crlf = await post({ body: 'ab\r\n'.repeat(31_250) });
    assert.equal(message(crlf), expected('4.2.0', 'ab\n'.repeat(1000).trimEnd() + '…'));
    assert.ok(crlf.ms < 5000, `${crlf.ms} ms`);
    const mentions = await post({ body: '@all '.repeat(25_000) });
    assert.equal(message(mentions), expected('4.2.0', `@${ZWSP}all `.repeat(600).trimEnd() + '…'));
    assert.ok(mentions.ms < 5000, `${mentions.ms} ms`);
});

test('waits for npm to list the version before posting', async () => {
    const result = await post({}, { FAKE_NPM_AFTER: '2' });
    assert.equal(result.npm.length, 3);
    assert.equal(message(result), expected('4.2.0', NOTES.trimEnd()));
    assert.equal(result.posts[0].npmBefore, 3, 'posted before npm listed the version');
});

test('posts with a warning when npm does not list the version in time', async () => {
    const result = await post({}, { FAKE_NPM_AFTER: 'never', NPM_WAIT_SECONDS: '2' });
    assert.equal(result.code, 0);
    assert.equal(result.posts.length, 1);
    assert.ok(result.npm.length > 1);
    assert.match(result.stdout, /^::warning::npm did not list langsys-js-svelte@4\.2\.0 within 2 seconds of the publish; announcing it anyway$/m);
});

test('a registry that never answers ends each read at its timeout, and the step within its window', async () => {
    const result = await post(
        {},
        {
            REAL_NPM: '1',
            NPM_REGISTRY: `http://127.0.0.1:${hangPort}/`,
            NPM_FETCH_TIMEOUT_MS: '300',
            NPM_WAIT_SECONDS: '2',
        }
    );
    assert.equal(result.code, 0);
    assert.equal(result.posts.length, 1);
    assert.ok(result.npm.length >= 1, result.npm.join('\n'));
    assert.match(result.stdout, /::warning::npm did not list .* announcing it anyway/);
    assert.ok(result.ms < 15_000, `${result.ms} ms`);
});

test('Mattermost answering 500 warns, exits 0 and names no host or token', async () => {
    forced = 500;
    try {
        const result = await post({});
        assert.equal(result.posts.length, 1);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /^::warning::The release could not be posted to Langsys Logs: Mattermost answered HTTP 500$/m);
        keepsSecrets(result);
    } finally {
        forced = null;
    }
});

test('a Mattermost that never answers ends the post at its timeout, with a warning', async () => {
    const result = await post({}, { MATTERMOST_BASE_URL: `http://127.0.0.1:${hangPort}/api/v4`, POST_TIMEOUT_SECONDS: '1' });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^::warning::The release could not be posted to Langsys Logs: Mattermost answered HTTP 000$/m);
    assert.ok(result.ms < 10_000, `${result.ms} ms`);
    keepsSecrets(result);
});

test('secrets pasted with a newline or spaces around them are read without them', async () => {
    const result = await post(
        {},
        {
            MATTERMOST_BASE_URL: ` ${baseUrl}/\n`,
            MATTERMOST_BOT_TOKEN: `${TOKEN}\r\n`,
            MATTERMOST_BOT_CHANNEL_ID: `\t${CHANNEL}\n`,
        }
    );
    assert.equal(result.code, 0);
    assert.equal(message(result), expected('4.2.0', NOTES.trimEnd()));
    keepsSecrets(result);
});

test("nothing listening warns, exits 0, and curl's own messages are silenced", async () => {
    const closed = createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${closed.address().port}/api/v4`;
    await new Promise((resolve) => closed.close(resolve));
    const result = await post({}, { MATTERMOST_BASE_URL: url });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /::warning::.*HTTP 000/);
    assert.equal(result.stderr, '');
    keepsSecrets(result);
});

test('without all three secrets it warns, naming the missing ones, posts nothing and exits 0', async () => {
    for (const name of SECRET_NAMES) {
        const result = await post({}, { [name]: '' });
        assert.equal(result.code, 0);
        assert.equal(result.posts.length, 0);
        assert.match(result.stdout, new RegExp(`^::warning::.*Mattermost secrets are not all available to this run; missing: ${name}$`, 'm'));
    }
    const none = await post({}, { MATTERMOST_BASE_URL: undefined, MATTERMOST_BOT_TOKEN: undefined, MATTERMOST_BOT_CHANNEL_ID: undefined });
    assert.match(none.stdout, /missing: MATTERMOST_BASE_URL, MATTERMOST_BOT_TOKEN, MATTERMOST_BOT_CHANNEL_ID$/m);
    assert.equal(none.posts.length, 0);
    // A real run is handed the values: HAS_<NAME> stands in for none of them.
    const flags = await post({}, { MATTERMOST_BOT_TOKEN: undefined, HAS_MATTERMOST_BOT_TOKEN: 'true' });
    assert.equal(flags.posts.length, 0);
});

test('without a tag, or for a tag with no release and no tag behind it, it warns, posts nothing and exits 0', async () => {
    const untagged = await post({}, {}, []);
    assert.equal(untagged.code, 0);
    assert.equal(untagged.posts.length, 0);
    assert.match(untagged.stdout, /^::warning::The release could not be posted to Langsys Logs: no release tag was given$/m);
    const unknown = await post({}, {}, ['v9.9.9']);
    assert.equal(unknown.code, 0);
    assert.equal(unknown.posts.length, 0);
    assert.match(unknown.stdout, /^::warning::.*: no release v9\.9\.9 in langsys\/langsys-js-svelte$/m);
});

/** The failure notice, as the deploy notice lays out a failed deploy. */
const failure = (version, job, { run = '12345678', duration } = {}) =>
    `##### ${PACKAGE} - :rotating_light: Release ${version ? `v${version} ` : ''}failed\n` +
    (version ? `\`Version\` ${version}\n` : '') +
    `\`Failed at\` ${job}\n` +
    `\`Run\` [${run}](https://github.com/${REPO}/actions/runs/${run})` +
    (duration === undefined ? '' : `\n\`Duration\` ${duration}s`);

/** The failure notice's run, as publish.yml's report-failure job makes it. */
async function report(args, env = {}) {
    received.length = 0;
    const result = await run({ ...SECRETS(), ...RUN, ...env }, ['--failed', ...args]);
    return { ...result, posts: received.slice() };
}

test("a failed release is reported with its version once known, its run's page and the job that failed", async () => {
    const versioned = await report(['release', 'v4.2.0']);
    assert.equal(versioned.code, 0);
    assert.equal(message(versioned), failure('4.2.0', 'release'));
    assert.match(versioned.stdout, /^Reported the failed release of langsys-js-svelte in Langsys Logs\.$/m);
    // Nothing to read first but the run's start: no release, and no version npm must list. The
    // stand-in has no start for it, so the Duration line is left out.
    assert.deepEqual(versioned.gh, [`api repos/${REPO}/actions/runs/12345678`]);
    assert.deepEqual(versioned.npm, []);
    keepsSecrets(versioned);
    const early = await report(['ci']);
    assert.equal(message(early), failure('', 'ci'));
});

test('the failure notice warns and exits 0 when it cannot be posted, or has no run to link to', async () => {
    forced = 500;
    try {
        const refused = await report(['release', 'v4.2.0']);
        assert.equal(refused.code, 0);
        assert.equal(refused.posts.length, 1);
        assert.match(refused.stdout, /^::warning::The failed release could not be reported in Langsys Logs: Mattermost answered HTTP 500$/m);
        keepsSecrets(refused);
    } finally {
        forced = null;
    }
    const secretless = await report(['release'], { MATTERMOST_BOT_TOKEN: undefined });
    assert.equal(secretless.code, 0);
    assert.equal(secretless.posts.length, 0);
    assert.match(secretless.stdout, /^::warning::The failed release could not be reported in Langsys Logs: .*missing: MATTERMOST_BOT_TOKEN$/m);
    const runless = await report(['release'], { GITHUB_RUN_ID: undefined });
    assert.equal(runless.code, 0);
    assert.equal(runless.posts.length, 0);
    assert.match(runless.stdout, /^::warning::The failed release could not be reported in Langsys Logs: no run to link to$/m);
});

/** The dry run's stdout: the secrets line, then the post between ::stop-commands::TOKEN and ::TOKEN::. */
function dry(stdout) {
    const out = stdout.split('\n');
    const start = out.findIndex((line) => line.startsWith('::stop-commands::'));
    assert.ok(start > 0, stdout);
    const token = out[start].slice('::stop-commands::'.length);
    assert.match(token, /^[0-9a-f]{32}$/);
    const end = out.indexOf(`::${token}::`);
    assert.ok(end > start, stdout);
    assert.equal(out.slice(end + 1).join(''), '');
    return { secrets: out.slice(0, start).join('\n'), token, post: JSON.parse(out.slice(start + 1, end).join('\n')) };
}

const FLAGS = Object.fromEntries(SECRET_NAMES.map((name) => [`HAS_${name}`, 'true']));

test('--dry-run prints the post of a tag or the latest release, read as the event, and posts nothing', async () => {
    received.length = 0;
    const tagged = await run(FLAGS, ['--dry-run', 'v4.1.0']);
    assert.equal(tagged.code, 0);
    const shown = dry(tagged.stdout);
    assert.equal(shown.secrets, 'The Mattermost secrets are available to this run.');
    assert.deepEqual(shown.post, {
        channel_id: '<MATTERMOST_BOT_CHANNEL_ID>',
        message: expected('4.1.0', 'Category moves.'),
    });
    assert.deepEqual(tagged.gh, [`api repos/${REPO}/releases/tags/v4.1.0`]);
    assert.deepEqual(tagged.curl, []);
    assert.deepEqual(tagged.npm, []);

    const latest = await run({ HAS_MATTERMOST_BOT_TOKEN: 'true', HAS_MATTERMOST_BASE_URL: 'false' }, ['--dry-run']);
    assert.equal(latest.code, 0);
    const again = dry(latest.stdout);
    assert.equal(again.secrets, 'The Mattermost secrets are not all available to this run; missing: MATTERMOST_BASE_URL, MATTERMOST_BOT_CHANNEL_ID.');
    assert.equal(again.post.message, expected('4.1.0', 'Category moves.'));
    assert.deepEqual(latest.gh, [`api repos/${REPO}/releases/latest`]);
    assert.notEqual(again.token, shown.token);

    // Outside Actions the repository comes from gh.
    const local = await run({ GITHUB_REPOSITORY: undefined }, ['--dry-run', 'v4.1.0']);
    assert.equal(dry(local.stdout).post.message, expected('4.1.0', 'Category moves.'));

    const large = await run({}, ['--dry-run', 'v5.0.0']);
    assert.equal(large.code, 0);
    assert.equal(dry(large.stdout).post.message, expected('5.0.0', 'ü'.repeat(3000) + '…'));

    // A tag with no release reads as one with empty notes; a tag that does not exist fails the dry run.
    const bare = await run({}, ['--dry-run', 'v4.0.9']);
    assert.equal(dry(bare.stdout).post.message, expected('4.0.9', ''));
    const none = await run({}, ['--dry-run', 'v9.9.9']);
    assert.notEqual(none.code, 0);
    assert.equal(received.length, 0);
});

test('--dry-run --failed prints the failure notice and posts nothing', async () => {
    received.length = 0;
    const result = await run({ ...FLAGS, ...RUN }, ['--dry-run', '--failed', 'release', 'v4.2.0']);
    assert.equal(result.code, 0, result.stderr);
    const shown = dry(result.stdout);
    assert.deepEqual(shown.post, { channel_id: '<MATTERMOST_BOT_CHANNEL_ID>', message: failure('4.2.0', 'release') });
    assert.equal(shown.secrets, 'The Mattermost secrets are available to this run.');
    assert.equal(received.length, 0);
    assert.deepEqual(result.gh, [`api repos/${REPO}/actions/runs/12345678`]);
});

test('--dry-run of notes holding workflow commands prints them inside the stop markers', async () => {
    const result = await run({}, ['--dry-run', 'v4.3.0']);
    assert.equal(result.code, 0);
    assert.equal(dry(result.stdout).post.message, expected('4.3.0', '::error::x\n::add-mask::y'));
});

/**
 * The workflows, read as text by indentation (Prettier keeps them at four spaces): a job is a line
 * `    name:` and what follows it, a step a line `            - ` and what follows it.
 */
function jobs(file) {
    const text = readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8').split('\n');
    const found = {};
    let name;
    for (const line of text.slice(text.indexOf('jobs:') + 1)) {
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

/** The announcing step is handed each secret under the name the script reads. */
function handsValues(step) {
    for (const name of SECRET_NAMES) {
        assert.match(step, new RegExp(`^ +${name}: \\$\\{\\{ secrets\\.${name} \\}\\}$`, 'm'), name);
    }
}

/** A dry run is handed only whether each secret is set, never a value. */
function handsFlags(step) {
    for (const name of SECRET_NAMES) {
        assert.match(step, new RegExp(`^ +HAS_${name}: \\$\\{\\{ secrets\\.${name} != '' \\}\\}$`, 'm'), name);
    }
    assert.doesNotMatch(step, /secrets\.\w+ \}\}/);
}

test('publish.yml posts after the publish, only when it succeeded, and never fails the release by it', () => {
    const { release, 'announce-dry-run': dryRun } = jobs('publish.yml');
    assert.match(release.header, /^ {8}if: github\.event_name == 'push'$/m);
    assert.match(release.header, /^ {8}environment: npm-publish$/m);

    // The step that publishes, then tags and makes the GitHub release; the post right after it, last.
    const publishAt = release.steps.findIndex((step) => /run: bash _dev_\/release\.sh publish "\$VERSION" "\$SUMMARY"$/m.test(step));
    const announceAt = release.steps.findIndex((step) => /run: bash _dev_\/announce-release\.sh "\$TAG"$/m.test(step));
    assert.ok(publishAt >= 0 && announceAt === publishAt + 1 && announceAt === release.steps.length - 1);
    const announce = release.steps[announceAt];
    assert.match(announce, /^ +if: success\(\) && steps\.plan\.outputs\.release == 'yes' && steps\.plan\.outputs\.notify == 'yes'$/m);
    assert.match(announce, /^ +TAG: \$\{\{ steps\.plan\.outputs\.tag \}\}$/m);
    assert.match(announce, /^ +continue-on-error: true$/m);
    // Longer than the five-minute window, with room for the last read, the post and their timeouts.
    const minutes = Number(/^ +timeout-minutes: (\d+)$/m.exec(announce)?.[1]);
    assert.ok(minutes * 60 > 300 + 20 + 10 + 30, `timeout-minutes: ${minutes}`);
    handsValues(announce);
    assert.doesNotMatch(announce, /github\.event\.release|NOTES|always\(\)|failure\(\)/);

    assert.match(dryRun.header, /^ {8}if: github\.event_name == 'workflow_dispatch'$/m);
    assert.doesNotMatch(dryRun.header, /environment:|id-token/);
    assert.equal(dryRun.steps.join('\n').includes('npm publish'), false);
    assert.match(dryRun.steps.at(-1), /run: bash _dev_\/announce-release\.sh --dry-run /);
    handsFlags(dryRun.steps.at(-1));
});

test('publish.yml reports a failed release, from its CI to its GitHub release, unless HEAD withholds it', () => {
    const { 'report-failure': report, release } = jobs('publish.yml');
    // Runs only when CI or the release failed, on a push: a pull request's dry run reports nothing.
    assert.match(report.header, /^ {8}needs: \[ci, release\]$/m);
    assert.match(report.header, /^ {8}if: failure\(\) && github\.event_name == 'push'$/m);
    assert.match(release.header, /^ {12}tag: \$\{\{ steps\.plan\.outputs\.release == 'yes' && steps\.plan\.outputs\.tag \|\| '' \}\}$/m);
    const held = report.steps.findIndex((step) => /run: bash _dev_\/release\.sh held$/m.test(step));
    const notice = report.steps.findIndex((step) => /run: bash _dev_\/announce-release\.sh --failed "\$JOB" \$\{TAG:\+"\$TAG"\}$/m.test(step));
    assert.ok(held > 0 && notice === held + 1 && notice === report.steps.length - 1, report.steps.join('\n---\n'));
    assert.match(report.steps[held], /^ +id: held$/m);
    const step = report.steps[notice];
    // A merge carrying [bump:none] reports nothing; [skip notification] never silences the notice.
    assert.match(step, /^ +if: steps\.held\.outputs\.held == 'no'$/m);
    assert.doesNotMatch(step, /notify/);
    assert.match(step, /^ +continue-on-error: true$/m);
    assert.match(step, /^ +timeout-minutes: \d+$/m);
    assert.match(step, /^ +JOB: \$\{\{ needs\.ci\.result == 'failure' && 'ci' \|\| 'release' \}\}$/m);
    assert.match(step, /^ +TAG: \$\{\{ needs\.release\.outputs\.tag \}\}$/m);
    handsValues(step);
});

/** A job's GITHUB_TOKEN permissions, as its header names them. */
function permissions(header) {
    const block = /^ {8}permissions:\n((?: {12}.*\n?)*)/m.exec(`${header}\n`);
    assert.ok(block, header);
    return Object.fromEntries([...block[1].matchAll(/^ {12}([\w-]+): (read|write|none)$/gm)].map(([, scope, level]) => [scope, level]));
}

test("every job that posts or prints a post may read the run's start, and the CI caller grants what ci.yml asks", () => {
    const publish = jobs('publish.yml');
    for (const name of ['release', 'report-failure', 'announce-dry-run']) {
        assert.equal(permissions(publish[name].header).actions, 'read', name);
    }
    const ci = jobs('ci.yml');
    assert.equal(permissions(ci.check.header).actions, 'read');
    // A called workflow's job asking for more than its caller grants fails the whole run at its start,
    // the release's included.
    const granted = permissions(publish.ci.header);
    const rank = { none: 0, read: 1, write: 2 };
    for (const [name, job] of Object.entries(ci)) {
        if (!/^ {8}permissions:$/m.test(job.header)) continue;
        for (const [scope, level] of Object.entries(permissions(job.header))) {
            assert.ok(
                rank[granted[scope] ?? 'none'] >= rank[level],
                `ci.yml's ${name} asks for ${scope}: ${level}, and publish.yml's ci job grants ${granted[scope] ?? 'none'}`
            );
        }
    }
    // The steps that post hand gh the workflow's token.
    const notice = publish['report-failure'].steps.find((step) => /announce-release\.sh --failed/.test(step));
    assert.match(notice, /^ +GH_TOKEN: \$\{\{ github\.token \}\}$/m);
});

test('ci.yml runs this test and the dry run on the latest release', () => {
    const { steps } = jobs('ci.yml').check;
    assert.ok(steps.some((step) => /run: node --test _dev_\/announce-release\.test\.mjs$/m.test(step)));
    const dryRun = steps.find((step) => /run: bash _dev_\/announce-release\.sh --dry-run$/m.test(step));
    assert.ok(dryRun);
    assert.match(dryRun, /GH_TOKEN: \$\{\{ github\.token \}\}/);
    handsFlags(dryRun);
});
