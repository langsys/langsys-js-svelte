// Whether this package works in a SvelteKit 3 app, where config lives in `sveltekit({...})` in
// vite.config and a `svelte.config.js` is an error. Packs the package (run `npm run package`
// first), installs the tarball into a fresh Kit 3 app with `langsysPreprocess()` in the plugin's
// `preprocess`, and checks four things:
//
//   1. `vite build` and `svelte-check` each run the transform on the app's components (a wrapper
//      around the preprocessor records the files each tool hands it);
//   2. `svelte-check` reports no errors;
//   3. the server renders `$t()` and a `<Translate>` block holding a variable;
//   4. in Chromium, `syncNavigation()` calls the core's `notifyNavigation()` on a link navigation
//      and on Kit 3's shallow `goto(url, { shallow: true })`, which runs the navigation hooks
//      (HINT-13: the URL changed). The page counts the `t` the core publishes after its first.
//
// Needs the npm registry and Playwright's Chromium. Exits 1 on any failed check.
//
//   npm run package && node _dev_/upgrade/kit3-probe.mjs [kit-version]
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const KIT = process.argv[2] ?? '3.5.3';
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = mkdtempSync(resolve(tmpdir(), 'langsys-kit3-probe-'));
const APP = resolve(WORK, 'app');
const TRACE = resolve(WORK, 'trace.tsv');
const failures = [];
const check = (ok, what) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) failures.push(what);
};
const run = (cmd, args, env = {}) =>
    execFileSync(cmd, args, { cwd: APP, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });

const tarball = resolve(WORK, execFileSync('npm', ['pack', '--silent', '--pack-destination', WORK], { cwd: REPO }).toString().trim());

const files = {
    'package.json': JSON.stringify({
        name: 'kit3-probe-app',
        private: true,
        type: 'module',
        devDependencies: {
            '@sveltejs/kit': KIT,
            '@sveltejs/adapter-node': '*',
            '@sveltejs/vite-plugin-svelte': '^7.0.0',
            '@types/node': '*',
            svelte: '^5.57.1',
            'svelte-check': '^4.8.0',
            typescript: '^6.0.0',
            vite: '^8.0.12',
        },
    }),
    'tsconfig.json': JSON.stringify({
        extends: '$app/tsconfig',
        include: ['src', '*'],
        exclude: ['src/service-worker'],
        compilerOptions: { strict: true, skipLibCheck: true, types: ['node'] },
    }),
    'vite.config.ts': `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { langsysPreprocess } from 'langsys-js-svelte/preprocess';
import { appendFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Records each file the transform is handed, and by which tool.
const ls = langsysPreprocess();
const traced = {
    ...ls,
    markup: (o: { content: string; filename?: string }) => {
        if (process.env.LS_TRACE) appendFileSync(process.env.LS_TRACE, \`\${process.env.LS_TOOL}\\t\${o.filename}\\n\`);
        return ls.markup!(o as never);
    },
};

export default defineConfig({ plugins: [sveltekit({ adapter: adapter(), preprocess: [vitePreprocess(), traced as never] })] });
`,
    'src/app.html':
        '<!doctype html><html lang="en"><head><meta charset="utf-8" />%sveltekit.head%</head><body><div style="display: contents">%sveltekit.body%</div></body></html>\n',
    'src/routes/+layout.svelte': `<script lang="ts">
    import { syncNavigation } from 'langsys-js-svelte/kit';
    import { tSignal } from 'langsys-js-typescript';
    let { children } = $props();
    syncNavigation();
    if (typeof window !== 'undefined') {
        const w = window as unknown as { __tsets: number };
        w.__tsets = -1;
        tSignal.subscribe(() => { w.__tsets += 1; });
    }
</script>
{@render children()}
`,
    'src/routes/+page.svelte': `<script lang="ts">
    import { Translate, t } from 'langsys-js-svelte';
    import { goto } from '$app/navigation';
    let name = $state('Ana');
</script>
<h1>{$t('Hello {name}', 'Greetings', { name })}</h1>
<Translate category="Home"><p>Welcome back, {name}.</p></Translate>
<a id="other" href="/other">other</a>
<button id="shallow" onclick={() => goto('/?panel=1', { shallow: true, state: { panel: true } })}>panel</button>
`,
    'src/routes/other/+page.svelte': '<a id="home" href="/">home</a>\n',
};
for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(resolve(APP, path)), { recursive: true });
    writeFileSync(resolve(APP, path), body);
}

run('npm', ['install', '--no-audit', '--no-fund', tarball]);
const installed = JSON.parse(run('npm', ['ls', '@sveltejs/kit', '--json'])).dependencies['@sveltejs/kit'].version;
console.log(`app on @sveltejs/kit ${installed}, work directory ${WORK}\n`);

const own = ['src/routes/+layout.svelte', 'src/routes/+page.svelte', 'src/routes/other/+page.svelte'];
const traced = (tool) =>
    new Set(
        readFileSync(TRACE, 'utf8')
            .split('\n')
            .filter((line) => line.startsWith(`${tool}\t`))
            .map((line) => line.slice(tool.length + 1))
    );
// A tool may hand the real path (/private/var/… on macOS) where WORK names a link to it.
const ran = (seen, file) => [...seen].some((path) => path.endsWith(`/app/${file}`));

writeFileSync(TRACE, '');
run('npx', ['vite', 'build'], { LS_TRACE: TRACE, LS_TOOL: 'build' });
const built = traced('build');
check(
    own.every((f) => ran(built, f)),
    `vite build runs the transform on the app's components (${own.filter((f) => ran(built, f)).length}/${own.length})`
);

run('npx', ['svelte-kit', 'sync']);
let checkOut;
let checkOk = true;
try {
    checkOut = run('npx', ['svelte-check', '--tsconfig', './tsconfig.json', '--output', 'machine'], { LS_TRACE: TRACE, LS_TOOL: 'check' });
} catch (error) {
    checkOk = false;
    checkOut = `${error.stdout ?? ''}${error.stderr ?? ''}`;
}
const checked = traced('check');
check(
    own.every((f) => ran(checked, f)),
    `svelte-check runs the transform from vite.config (${own.filter((f) => ran(checked, f)).length}/${own.length})`
);
check(checkOk && / 0 ERRORS /.test(checkOut), `svelte-check reports no errors (${checkOut.trim().split('\n').at(-1)})`);

const port = await new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => done(port));
    });
});
const server = spawn('node', ['build'], { cwd: APP, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: 'ignore' });
const base = `http://127.0.0.1:${port}`;
try {
    let html = '';
    for (let i = 0; i < 50 && !html; i++) {
        html = await fetch(base).then(
            (r) => r.text(),
            () => ''
        );
        if (!html) await new Promise((r) => setTimeout(r, 100));
    }
    check(html.includes('<h1>Hello Ana</h1>'), 'the server renders $t() with its param');
    check(/Welcome back, (<!--[^>]*-->)*Ana(<!--[^>]*-->)*\./.test(html), 'the server renders a <Translate> block holding a variable');

    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const sets = () => page.evaluate(() => window.__tsets);
        await page.goto(base);
        await page.waitForFunction(() => typeof window.__tsets === 'number');
        await page.waitForTimeout(300);
        const start = await sets();
        await page.click('#other');
        await page.waitForURL(`${base}/other`);
        await page.waitForTimeout(300);
        const afterLink = await sets();
        await page.click('#home');
        await page.waitForURL(`${base}/`);
        await page.click('#shallow');
        await page.waitForURL(`${base}/?panel=1`);
        await page.waitForTimeout(300);
        const afterShallow = await sets();
        check(start === 0, `nothing is republished on the first page (${start})`);
        check(afterLink === start + 1, `a link navigation calls notifyNavigation() once (${afterLink - start})`);
        check(afterShallow === afterLink + 2, `a shallow goto calls notifyNavigation() (${afterShallow - afterLink - 1})`);
        check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
    } finally {
        await browser.close();
    }
} finally {
    server.kill();
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
