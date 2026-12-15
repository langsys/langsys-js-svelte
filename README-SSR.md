# SSR Usage Guide

This guide shows how to use `langsys-js-svelte` with SvelteKit so the browser does
not re-fetch a catalog the server already has.

> [!IMPORTANT]
> **There are two patterns, and they differ in what they can do.** This guide's main
> walkthrough covers `init({ initialTranslations })` in `onMount`, which does **not**
> server-render translated copy. A second pattern — seeding the catalog signals
> directly in a layout component body — **does**, and is measured safe under
> concurrency. If server-rendered translated body copy is what you're after, read
> [Server-rendering translated copy](#server-rendering-translated-copy) first.

## What this does — and what it does not

This section describes the `onMount` pattern below. The two things people expect from
"SSR translations" are not what _this_ pattern delivers, and the difference is
invisible to every cheap check.

**What you get:**

- **One catalog fetch instead of two.** The server fetches; the client is handed the
  result and skips its own request.
- **Translations ready at hydration.** No network round-trip between the page becoming
  interactive and the text being correct.
- **A current catalog per request** — no stale build-time snapshot.
- **Lower API usage and cost.**

**What you do not get:**

- **Server-rendered translated body copy.** `LangsysApp.init()` runs in `onMount`,
  which does not execute during SSR. The catalog is therefore empty while the server
  renders, and `$t('Welcome', 'HomePage')` falls back to its first argument — the base
  phrase. **Your server HTML is in the base language.** The client corrects it after
  hydration.
- **SEO benefit for that copy.** A crawler reading the server response sees base
  language. See [Translated `<head>` for SEO](#translated-head-for-seo) below for the
  part you _can_ fix, and fix deliberately.

The honest one-line summary: `initialTranslations` removes the **second fetch** and the
flash-to-correct-text that fetch caused. It does not move rendering to the server —
[the other pattern](#server-rendering-translated-copy) does.

### Why `init()` goes in `onMount` — and why the usual reason is wrong

You will see this explained as "`document is not defined` on the server." That is not
the reason, and believing it leads somewhere bad: a reader who accepts it concludes a
`typeof window !== 'undefined'` guard makes server-side init safe.

It does not. Server-side init **works** — and then corrupts concurrent requests. In
`langsys-js-typescript`, `LangsysApp` is a module-level singleton, the catalog and
loaded-locale live in module-level signals, and `Translations` subscribes to those
globals in its own constructor. A "per-request instance" is not isolated from them.
Under any real concurrency, one visitor's locale overwrites another's mid-render.

So `onMount` is not a workaround for a missing DOM — it is what keeps request state out
of process-global state. Do not move it behind a `window` guard.

## SvelteKit implementation

### Step 1: Server-side data fetching

Two things here are easy to get wrong and fail quietly. Both are called out in the
comments.

```typescript
// src/routes/+layout.server.ts
import { LangsysApp, canonicalizeLocale, type iCategories } from 'langsys-js-svelte';
import { LANGSYS_PROJECT_ID, LANGSYS_API_KEY } from '$env/static/private';
import { PUBLIC_LANGSYS_API_KEY } from '$env/static/public';

// The locales configured on your Langsys project, in the SDK's lowercase form, which
// `detectPreferredLocale` and `canonicalizeLocale` answer in. The translations endpoint
// matches a locale exactly — if your project's Spanish is `es-cr`, then `locale=es` is a
// 422, not a fuzzy match onto it.
const SUPPORTED = ['en-us', 'es-cr', 'fr-fr', 'it-it'];
const BASE_LOCALE = 'en-us';

/** A candidate locale in the SDK's form when the project serves it, else undefined. */
const served = (candidate: string | null | undefined) => {
    const locale = candidate ? canonicalizeLocale(candidate) : '';
    return SUPPORTED.includes(locale) ? locale : undefined;
};

export async function load({ fetch, request, url, locals, setHeaders }) {
    // The first usable candidate, as "Choosing the locale" below says: the URL your app routes by
    // (`?lang=` here), then the locale the visitor chose (a cookie or session value), then
    // Accept-Language, else the base locale. A candidate the project does not serve is skipped.
    const fromUrl = served(url.searchParams.get('lang'));
    // `detectPreferredLocale` is pure — it reads the header and touches no SDK state, so it is
    // safe on the server — and answers `false` when nothing in SUPPORTED matches. It is asked only
    // when the request sends the header: without one it reads the runtime's own languages (Node
    // has a `navigator`), which are the server's, not the visitor's.
    const header = request.headers.get('accept-language');
    const locale = fromUrl || served(locals.userLocale) || (header && LangsysApp.detectPreferredLocale(header, SUPPORTED)) || BASE_LOCALE;

    // Unless the URL decided, the response depends on the cookie and the header, so say so.
    // Without `Vary`, a CDN caches the first visitor's language and serves it to everyone after them.
    if (!fromUrl) setHeaders({ vary: 'Cookie, Accept-Language' });

    const response = await fetch(`https://api.langsys.dev/api/translations?project_id=${LANGSYS_PROJECT_ID}&locale=${locale}`, {
        headers: {
            'x-Authorization': LANGSYS_API_KEY,
            'Content-Type': 'application/json',
        },
    });
    const result = await response.json();

    return {
        locale,
        translations: result.data as iCategories,
        projectId: LANGSYS_PROJECT_ID,
        apiKey: PUBLIC_LANGSYS_API_KEY, // use a read-only key for the client
    };
}
```

> **Choosing the locale.** Take the first usable candidate from the URL (a path segment,
> subdomain or query parameter your app routes by), then a cookie or session value your app
> set (`locals.userLocale` above), then `Accept-Language`; otherwise the base locale. Check
> every candidate against the locales the project serves and skip one it doesn't — never
> serve it, and never write it back to a cookie. A locale taken from the URL needs no `Vary`,
> because the URL is already the cache key.

> **Use `/api/translations?project_id=…&locale=…`.** This is the route the SDK itself
> calls, so a hand-rolled server fetch and the client's later fetches agree. The older
> `/api/projects/{id}/translations?locale=…` form still answers, but it resolves
> locales more loosely than the current route — so a bare `es` succeeds there and then
> 422s from the client, and you get a working server payload paired with an empty
> client catalog. Matching the SDK's route is what keeps that from happening.

### Step 2: Client-side initialization

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
    import { writable } from 'svelte/store';
    import { onMount } from 'svelte';
    import { LangsysApp, type iLangsysInitConfig } from 'langsys-js-svelte';
    import type { PageData } from './$types';

    let { data, children }: { data: PageData; children: any } = $props();

    const userLocale = writable(data.locale);

    // onMount, not a `typeof window` guard — see "Why init() goes in onMount" above.
    onMount(async () => {
        const config: iLangsysInitConfig = {
            projectid: data.projectId,
            key: data.apiKey,
            UserLocaleStore: userLocale,
            baseLocale: 'en-US',
            initialTranslations: data.translations,
            initialTranslationsLocale: data.locale,
            ssrTokenStrategy: 'client',
        };

        await LangsysApp.init(config);
    });
</script>

{@render children()}
```

### Step 3: Using translations

```svelte
<!-- src/routes/+page.svelte -->
<script lang="ts">
    import { t } from 'langsys-js-svelte';
</script>

<h1>{$t('Welcome', 'HomePage')}</h1><p>{$t('Description', 'HomePage')}</p><p>{$t('Hello, {name}!', 'HomePage', { name: 'Sarah' })}</p>
```

These render base language in the server HTML and correct themselves at hydration.
That is expected — see [What this does](#what-this-does--and-what-it-does-not).

> Inside `<Translate>` and `<Phrase>` markup, `{name}` is a Svelte expression. With the
> build-time transform (`langsysPreprocess()` in the `preprocess` list) it becomes the placeholder
> `{name}` with the value as a param; without it, write `%name%` and pass `params`. The `{name}`
> above is a JavaScript string argument to `$t()`, which needs neither. See the main `README.md`.

## Rendering inside a request scope

A server process renders for many visitors at once, and the SDK's catalog normally lives in
module state shared by all of them. A **request scope** gives each request its own locale,
catalog and missed-phrase collection. `createLangsysHandle` opens one per request:

```typescript
// src/hooks.server.ts
import { createLangsysHandle } from 'langsys-js-svelte/kit/server';

export const handle = createLangsysHandle({
    // The request's locale: the URL first, then a cookie or session value, then Accept-Language,
    // each checked against your project's locales (see "Choosing the locale" above).
    locale: (event) => event.locals.locale,
});
```

```typescript
// src/hooks.client.ts — SvelteKit 2.10 or later, or 3, which run the `init` hook before hydration
import { hydrateFromServer } from 'langsys-js-svelte/kit';

export const init = () => hydrateFromServer();
```

For each request the handle opens a scope, renders the whole response inside it — `load`, its
`await`s and every component — writes the scope's catalog into the page, and closes the scope
after the response. `hydrateFromServer()` puts that catalog in place before hydration, so the
first client render matches the served HTML. Inside the scope `$t`, `$currentlyLoadedLocale` and
`$sTranslations` all read this request's locale and catalog, and an `await` before a read is safe.
Measured with 800 concurrent Italian and German renders that await before they read: none served
the wrong locale.

- **Server init.** Call `LangsysApp.init()` once on the server — with the key, and
  `ssrTokenStrategy: 'server'` if phrases missed during a server render should be registered.
  When the key may write, a scope's misses are sent after the response, never while the visitor
  waits; a read-only key sends nothing.
- **Options.** `catalog` hands the scope a catalog you already have (otherwise it is fetched, at
  most once per locale per request); `match` limits which requests get a scope; `seed: false`
  skips the inline script, for a CSP that forbids inline scripts, SvelteKit's `kit.csp` among
  them, since it gives its nonce or hashes only to SvelteKit's own scripts: the client then has no
  seed, and `hydrateFromServer()` finds none and returns `false`; `storage` supplies your own
  `AsyncLocalStorage`.
- **More than one project.** `credentials` gives a request its own project id and API key, for
  an app that serves several projects from one server:

    ```typescript
    export const handle = createLangsysHandle({
        locale: (event) => event.locals.locale,
        credentials: (event) => event.locals.tenant?.langsys, // { projectid, key } or undefined
    });
    ```

    The request's catalog, every request its render makes and the misses sent after the response
    go out under them, never under another request's, however renders interleave. A request given
    none sends under the credentials `init()` set. A read key is allowed: whether a request may
    write is its own key's. With `catalog` as well, nothing tells the scope what its key may write,
    so it sends nothing after the response and the browser registers what the page missed. The key
    is never written into the page.

- **Reference lists.** Inside the scope, `LangsysApp.getCountries()` and the other lists
  (README, _Utilities_) name their list in the request's locale when given none. The core holds
  each list per display locale for the life of the process, so a later request in that locale
  answers it with no request. Each request with `credentials` reads under its own.
- **Components.** With the build-time transform, `<Translate>` and `<Phrase>` are rendered
  translated in the served HTML, their hosts stamped with the block's id, and the misses of a
  server render are registered through the scope after the response. A block the transform
  cannot read — or any block without the transform — is served as its source, with no resolved
  marker and with an app-supplied `custom_id` stamped, and is translated after hydration; with
  `debug: true` the SDK says why, once per reason.

With a request scope you do not need the component-body seed below.

## Server-rendering translated copy

The pattern above cannot server-render body text, because `init()` runs in `onMount`.
If you need the server HTML itself to be translated — for crawlers, for a returning
user's first paint — also seed the catalog signals **synchronously in the layout
component body**.

This **replaces the layout from [Step 2](#step-2-client-side-initialization)**; it
still calls `init()`, because the seed alone gives you no locale switching and no
missing-token registration.

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
    import { onMount } from 'svelte';
    import { writable } from 'svelte/store';
    import { LangsysApp, sTranslations, currentlyLoadedLocale } from 'langsys-js-svelte';
    import type { PageData } from './$types';

    let { data, children }: { data: PageData; children: any } = $props();
    const userLocale = writable(data.locale);

    // Seed synchronously in the body: this is the only position that runs during
    // SSR and during the hydration pass. `?? {}` matters — a null or undefined
    // catalog makes the next `$t()` throw, not fall back.
    sTranslations.set(data.translations ?? {});
    currentlyLoadedLocale.set(data.locale);

    // The body runs ONCE per component instance. SvelteKit keeps the root layout
    // mounted across client-side navigation, so without this effect the catalog
    // would stay on the locale you first landed on. Effects do not run during SSR,
    // so this does not disturb the server render.
    $effect(() => {
        sTranslations.set(data.translations ?? {});
        currentlyLoadedLocale.set(data.locale);
    });

    onMount(async () => {
        await LangsysApp.init({
            projectid: data.projectId,
            key: data.apiKey,
            UserLocaleStore: userLocale,
            baseLocale: 'en-US',
            initialTranslations: data.translations ?? {},
            initialTranslationsLocale: data.locale,
            ssrTokenStrategy: 'client',
        });
    });
</script>

{@render children()}
```

with `+layout.server.ts` fetching the catalog as in
[Step 1](#step-1-server-side-data-fetching). `$t(...)` in the page then resolves during
SSR, and the server HTML is in the user's language.

### Why this is safe, and exactly how far the safety goes

The catalog lives in **module-level signals** — process-global, shared by every
concurrent request. That is normally a reason not to write to them per request. It is
safe here because a SvelteKit page render is one uninterrupted synchronous pass: the
layout body and the page beneath it run without yielding, so no other request can seed
between your seed and your reads.

Measured on a production `adapter-node` build, 8 locales in flight together:

| placement of the seed                                | requests | wrong-locale responses |
| ---------------------------------------------------- | -------- | ---------------------- |
| layout component body                                | 400      | **0**                  |
| layout component body, base locale excluded          | 350      | **0**                  |
| `hooks.server.js` `handle()`, awaiting before render | 80       | **70**                 |

> [!WARNING]
> **Seed in the component body — never in a hook or an async server module.** A
> `hooks.server.js` seed is the natural place to put per-request setup and it is the
> one placement that breaks: anything that seeds and then `await`s before rendering
> leaves a window in which other requests overwrite the globals, and responses come
> back confidently in the wrong language. The failures converge on a single locale
> rather than scattering, so sampling a few responses looks like a config error rather
> than a race.

> [!CAUTION]
> **This depends on Svelte's default synchronous SSR, and one config flag removes it.**
> `render()` from `svelte/server` returns a `RenderOutput` — an object carrying
> `body`/`head`, which is also a thenable. In the default mode it is fully populated
> synchronously. Turning on `compilerOptions.experimental.async` lets you write a
> component that awaits, and if the `$t()` read lands after that await, the seed and
> the read are no longer in one pass. **Measured on Svelte 5.55.8, four locales
> rendering concurrently:**
>
> | Shape                                         | `experimental.async` | Wrong-locale responses |
> | --------------------------------------------- | -------------------- | ---------------------- |
> | No `await` in the tree                        | off                  | 0 / 4                  |
> | No `await` in the tree                        | on                   | 0 / 4                  |
> | `await` in a parent's script, read in a child | on                   | 0 / 4                  |
> | `await` then read **in the same script**      | on                   | **3 / 4**              |
>
> So the flag alone does not break the pattern — the compiler hoists an await into
> `$$renderer.run(…)` and keeps rendering children synchronously, which is why the
> first three rows are clean. What breaks it is an await with the read positioned
> _after_ it in the same closure, because Svelte then defers the read into the async
> continuation, by which time another request has re-seeded the process globals. That
> is also the most natural way to write it — `const data = await something;` and then
> read — and the failures converge on whichever request seeded last rather than
> scattering, so sampling a few responses looks like a config error. If you enable the
> flag, this pattern is no longer safe and you need request-scoped state.

Two further limits:

- **`{#await}` and streamed `load` promises still render nothing server-side** (in the
  default sync mode). They cannot leak a wrong locale — Svelte never resolves them
  during SSR, so no read happens at all — but the `:then` content is absent from the
  server HTML. Anything that must reach a crawler cannot sit behind one.
- **A failed catalog fetch needs handling.** See
  [When the catalog fetch fails](#when-the-catalog-fetch-fails).

### It also removes the stale-locale flash

`sTranslations` is persisted to `localStorage` and re-seeded from it at module load,
before `init()` runs — while `currentlyLoadedLocale` is _not_ persisted, so the stored
catalog carries no locale tag and nothing can tell it is stale. A returning visitor's
first paint therefore renders **the locale they previously viewed**:

```
catalog after module load : {"Greeting":{"Hello":"Ciao"}}   (previous visit)
FIRST PAINT               : "Ciao"                          (user requested Spanish)
after init() lands        : "Hola"
```

Under SSR that is worse, not better: correct server HTML is _replaced_ at hydration by
the stale locale. The body seed closes it, because it runs during the hydration render
pass before any child reads:

```
without a body seed   after hydration: "Ciao"
with a body seed      after hydration: "Hola es-ES"    (no flash)
```

`init({ initialTranslations })` in `onMount` does **not** close it — `onMount` runs
after hydration, so the stale paint has already happened.

## When the catalog fetch fails

**Return an empty catalog, never `null` or `undefined`.** `$t()` reads
`catalog[category][phrase]`; the optional chain is on the _second_ hop, so a nullish
catalog throws a `TypeError` on the first lookup — a 500 during SSR, and the same throw
again at hydration. An empty object falls back to base language, which is what you
want.

```typescript
// src/routes/+layout.server.ts — the Step 1 load, with the fetch made failure-safe
export async function load({ fetch, request, url, locals, setHeaders }) {
    const fromUrl = served(url.searchParams.get('lang'));
    const header = request.headers.get('accept-language');
    const locale = fromUrl || served(locals.userLocale) || (header && LangsysApp.detectPreferredLocale(header, SUPPORTED)) || BASE_LOCALE;
    if (!fromUrl) setHeaders({ vary: 'Cookie, Accept-Language' });

    // A non-2xx is not an exception, so check `response.ok` as well as catching.
    let translations = {} as iCategories;
    try {
        const response = await fetch(`https://api.langsys.dev/api/translations?project_id=${LANGSYS_PROJECT_ID}&locale=${locale}`, {
            headers: { 'x-Authorization': LANGSYS_API_KEY, 'Content-Type': 'application/json' },
        });
        if (response.ok) translations = ((await response.json()).data ?? {}) as iCategories;
    } catch {
        // leave it `{}` — base language, never null
    }

    return {
        locale,
        translations,
        projectId: LANGSYS_PROJECT_ID,
        apiKey: PUBLIC_LANGSYS_API_KEY,
    };
}
```

Do the fallback **here, in `load`** — not by skipping the seed in the component. The
component body must seed unconditionally: it is the only write, and the signals are
process-global, so a request that skips it renders with whatever the _previous_ request
left behind. That is how you get Italian served under `<html lang="es-ES">`:

```
GET /it-IT  ->  "Ciao"   (fine)
GET /es-ES  ->  "Ciao"   <-- Italian, served as lang="es-ES"
```

Mislabelled content, which search engines treat worse than untranslated content, and it
persists until something else succeeds. It is invisible from a cold process — with
nothing cached yet the failing request falls back to base language and looks correct —
so test it warm.

## Translated `<head>` for SEO

> [!NOTE]
> This section applies to the `onMount` pattern. If you use the
> [body seed](#server-rendering-translated-copy), `$t()` resolves during SSR and
> works directly in `<svelte:head>` — you do not need the manual lookup below.

Because `$t` renders base language on the server under that pattern, `<title>` and `<meta>` resolved
through `$t` are base language too — which is the one place it actually costs you.

Fix it by reading the server-fetched catalog directly. `data.translations` is a plain
`iCategories` object — `categories[category][phrase]` — so no SDK involvement, no
globals, and it works during SSR:

```svelte
<!-- src/routes/+layout.svelte, or any +page.svelte -->
<script lang="ts">
    let { data } = $props();

    // Plain object lookup against the server payload. Falls back to the phrase
    // itself, exactly as $t() does.
    const seo = (phrase: string, category: string) => data.translations?.[category]?.[phrase] || phrase;
</script>

<svelte:head>
    <title>{seo('Welcome', 'SEO')}</title>
    <meta name="description" content={seo('Description', 'SEO')} />
</svelte:head>
```

Under the `onMount` pattern this is the supported way to get translated `<head>`
content — a deliberate bypass, not a workaround for a bug.

## Locale switching

Update the `userLocale` writable; the SDK reacts and fetches the new locale's
translations. Set a tag your project actually has — see the note in Step 1.

```svelte
<script lang="ts">
    import { LangsysApp } from 'langsys-js-svelte';
    import { writable } from 'svelte/store';

    // (assume userLocale was created at the layout level and is in scope)
    function changeLocale(newLocale: string) {
        $userLocale = newLocale; // subscribers in the SDK trigger a fetch
        // Optional: explicitly await the in-flight fetch:
        return LangsysApp.translationsLoadingPromise;
    }
</script>

<button onclick={() => changeLocale('es-CR')}>Español</button>
<button onclick={() => changeLocale('fr-FR')}>Français</button>
```

## Plain Node.js SSR

For non-SvelteKit SSR implementations. The same caveat applies — the server render is
base language; seeding removes the client's fetch:

```javascript
// server.js
import { render } from 'svelte/server';
import App from './App.svelte';

const translations = await fetch(/* ... */).then((r) => r.json());

const { html, head } = render(App, {
    props: { initialTranslations: translations, locale: 'en-US' },
});

res.send(`
<!DOCTYPE html>
<html>
<head>${head}</head>
<body>
    ${html}
    <script>
        window.__INITIAL_TRANSLATIONS__ = ${JSON.stringify(translations)};
        window.__INITIAL_LOCALE__ = 'en-US';
    </script>
    <script src="/app.js"></script>
</body>
</html>
`);
```

```javascript
// client.js
import { LangsysApp } from 'langsys-js-svelte';
import { writable } from 'svelte/store';

const userLocale = writable(window.__INITIAL_LOCALE__);

LangsysApp.init({
    projectid: 'your-project-id',
    key: 'your-api-key',
    UserLocaleStore: userLocale,
    initialTranslations: window.__INITIAL_TRANSLATIONS__,
    initialTranslationsLocale: window.__INITIAL_LOCALE__,
});
```

## Benefits

### Performance

- No duplicate API calls (server + client).
- Translations ready immediately on hydration — no post-hydration fetch, so no
  flash from base language to translated text once the page is live.
- Faster Time to Interactive (TTI).
- Reduced API usage and costs.

### Correctness

- A catalog fetched per request, not baked in at build time.
- Server and client agree on the locale, because both are handed the same resolved tag.

### Developer experience

- Simple configuration.
- Full TypeScript support, including compile-time-checked interpolation params on `$t()`.

> Not on this list for the `onMount` pattern, deliberately: server-rendered translated
> body copy, and the SEO benefit that would follow from it. The
> [body seed](#server-rendering-translated-copy) does deliver both.

## Configuration options

### SSR token strategy

Control how missing tokens are handled during SSR:

```typescript
{
    ssrTokenStrategy: 'client' | 'server' | 'auto';
}
```

- `'client'` (default) — the server collects **nothing**; registration happens only from the browser.
- `'server'` — send tokens immediately from the server.
- `'auto'` — the server sends a short list of misses and leaves the rest to the browser. In a request scope (`createLangsysHandle`) it sends a render's misses when there are fewer than 5, and otherwise none; without one it sends the first 5.

**"Queue on the server, send from the client" is not what `'client'` does, and is not
possible.** Under SSR the server instance declines to collect (`shouldQueueForWrite()`
returns `false`), and the post-hydration flush runs in the browser's module instance — a
different object in a different process. There is no channel carrying a queue client-ward;
`initialTranslations` goes the other way.

**So server-only content is discovered by neither lane.** Markup that renders exclusively
during SSR — a branch the browser never takes, anything gated on `!browser` — never reaches
the browser's collector and was never collected on the server either. It fails silently: no
error, no failed request, and no discovery hint, because SSR does not hint.

Reach for `ssrTokenStrategy: 'server'` on those pages — after checking the precondition below.

> [!IMPORTANT]
> **`'server'` requires your origin server's address to be allow-listed for the key.**
> Registrations under `'server'` originate from your server process, so the API sees your
> **origin server's IP**, not a visitor's. If that address is not allow-listed, the SDK makes
> zero registration attempts by design — no error, no request, nothing in the catalog, and no
> discovery hint. `'auto'` sends its small batches the same way and has the same precondition.

### Debug mode

```typescript
{
    debug: true,
    initialTranslations: data.translations,
    initialTranslationsLocale: data.locale,
}
```

Look for:

- `SSR initial translations config:` on init — confirms pre-fetched data is detected.
- `Using pre-fetched translations for locale` — confirms the initial fetch was skipped.
- `Locale change detected!` — fires on a subsequent locale switch.

Run with `debug: true` in development and leave it on until you have seen these — the
three lines above are `Logger.log()` calls, which _are_ debug-gated.

A **failed** catalog fetch is not gated. `Logger.warn()` and `Logger.error()` emit
regardless of the `debug` setting, so a rejected fetch always prints. Verified by
executing the published SDK against the live API with `debug: false` and a locale the
project does not have:

```
[Langsys Warning] LangsysAppAPI failed to query { …"The locale provided is not a
                  base or target locale for this project"…, http: { status: 422 } }
[Langsys Error]   Error HTTP 422: Unprocessable Content
```

Two lines, always. What they _don't_ say is which locale was rejected or which tags the
project accepts — so if your page renders base language, check the console before
assuming the catalog is simply untranslated.

## Important notes

1. **One-time use.** `initialTranslations` is consumed only at init. Locale changes
   after init go through the normal fetch path.
2. **Matching locales.** Always provide `initialTranslationsLocale` with
   `initialTranslations` so the SDK knows what locale the data represents.
3. **Exact locale tags.** The value must be one of your project's configured locales,
   spelled the same way. Casing and `_` are normalized (`es_cr` and `es-CR` are both `es-cr`), but a bare
   language is _not_ widened to a region — `es` will not find `es-CR`. Resolve with
   `LangsysApp.detectPreferredLocale(header, supportedLocales)`, which does the
   language-to-region match for you.
4. **Data format.** The translations payload must match the `iCategories` shape
   returned by `LangsysAppAPI.getTranslations()`.
5. **Cache.** The 60-second locale cache still applies. Pre-fetched translations count
   as cached.
6. **Token creation.** Use a read-only API key for the client in production — missing
   tokens won't be sent. Keep the write key on the server (and ideally pre-populate
   tokens via your local dev environment).
7. **Dedupe `hreflang` alternates by URL token.** If you generate `<link rel="alternate">`
   tags or a locale switcher from your locale list with a keyed `{#each}`, two locales
   that share a URL token (`zh-Hant` and `zh-Hans` both shortened to `zh`) throw
   `each_key_duplicate` — and in SvelteKit that error blanks **every page on the site**,
   not just the affected locale. Adding a locale in the Translation Manager can
   therefore take a site down with no deploy. Dedupe on the token you key by, and keep
   script subtags distinct so `zh-Hant`/`zh-Hans` still route separately.

## Troubleshooting

### `curl` cannot tell you whether this is working — under the `onMount` pattern

Body copy translates _after_ hydration, so `curl https://… | grep` shows base language
on a perfectly healthy page — and on a completely broken one. A page with an empty
catalog, a wrong locale, or a template bug looks byte-identical to a working page under
any check that does not run JavaScript.

Verify in a real browser after hydration, or with a headless browser that executes
scripts. If you need a server-side check, assert on the seeded payload (that the inline
`__INITIAL_TRANSLATIONS__` / `data.translations` blob is present, non-empty, and for the
expected locale) — not on the rendered text.

Under the [body seed](#server-rendering-translated-copy) this inverts: the server HTML
_is_ translated, so base language in `curl` output is a genuine failure signal and one
of the cheapest checks you have.

### Translations not appearing

- Check that `initialTranslationsLocale` matches the `UserLocaleStore` value at init.
- Check the locale is one of your project's configured tags (note 3 above). A
  mismatched tag returns 422 and leaves the catalog empty. This always logs — a
  `[Langsys Warning] LangsysAppAPI failed to query` and a `[Langsys Error] Error HTTP
422`, both ungated — but neither names the offending locale, so it is easy to read
  past.
- Verify the translations payload matches the `iCategories` shape.
- Enable `debug: true` and look for the messages above.

### Every string renders as its category name

Almost always a stale `langsys-js-typescript`. If your bundler inlines a `link:`,
`file:`, or workspace copy of the SDK, **the deploying machine's checkout is what
ships** — an old build there produces this across the entire site while the build
succeeds and type-checks cleanly. Depend on the published npm package,
and check the resolved version in your lockfile, not in a local `node_modules`.

### Still seeing duplicate API calls

- Confirm both `initialTranslations` _and_ `initialTranslationsLocale` are passed.
- Confirm the locale hasn't drifted between server and client.
- Note that the _first_ render calling `$t(...)` legitimately precedes `init()` — it
  runs before `onMount`. That is the base-language render, not a bug, and not something
  to fix by initializing earlier.

### TypeScript errors on `$t()`

- Placeholders are compile-time-checked: `$t('Hello, {name}!', 'Cat')` _requires_ a
  params object with `name`. Either add the key or remove the placeholder.
- Allowed param value types: `string | number | Date | boolean`.

## Example project structure

```
src/
├── routes/
│   ├── +layout.server.ts   # Fetch translations
│   ├── +layout.svelte      # Initialize Langsys
│   └── +page.svelte        # Use translations
├── lib/
│   └── stores/
│       └── locale.ts       # User locale writable (if you keep it separate)
└── app.html
```

## Migration from v2.x

If you're migrating from `langsys-js-svelte` v2.x, the SSR plumbing is unchanged —
`initialTranslations` / `initialTranslationsLocale` work exactly as before. The only
call-site difference is template usage:

```svelte
<!-- v2.x -->
<h1>{$_['HomePage']['Welcome']}</h1>

<!-- v3.0+ -->
<h1>{$t('Welcome', 'HomePage')}</h1>
```

See the [CHANGELOG](https://github.com/langsys/langsys-js-svelte/blob/main/CHANGELOG.md) for the full breaking-change list.
