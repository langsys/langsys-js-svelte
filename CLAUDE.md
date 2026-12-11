# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`langsys-js-svelte` is a Svelte 5 binding over the framework-agnostic [`langsys-js-typescript`](https://github.com/langsys/langsys-js-typescript) package. The base SDK owns the API client, translation lifecycle, token discovery, DOM tokenizer, and SSR-aware token strategies. This package is intentionally thin and contains only Svelte-native concerns.

**Version compatibility:**

- v4.x — Svelte 5 + `$t()`, over `langsys-js-typescript` 0.7: the build-time transform (`/preprocess`), the SvelteKit entries (`/kit`, `/kit/server`), and registration only where the server lets the session write.
- v3.x — Svelte 5 + the function-call `$t()` API. Depends on `langsys-js-typescript`.
- v2.x — Svelte 5, proxy-based `$_['Cat']['Phrase']` API, self-contained.
- Pre-v2 — Svelte 3/4 client-only. Tag `v-last-svelte4-compat`.

## Layout

```
README.md                         # ships in the tarball
README-SSR.md                     # ships in the tarball (since 3.6.15); SSR patterns, incl. the component-body seed
skill/                            # ships in the tarball (since 4.0.2): the langsys-svelte agent skill
    SKILL.md                      # the shared preamble, then what Svelte changes; links the topic files beside it
    preamble.md                   # langsys-skill's preamble template, word for word
src/lib/
    index.ts                      # public exports — LangsysApp wrapper, t store, components, type re-exports
    adapters.ts                   # writable<T> → Signal<T> adapter (svelte/store get → .get())
    proxy-handler.ts              # the forwarding handler behind the LangsysApp proxy
    stores.ts                     # writeEnabled — the core's signal, wrapped so hydration reads it as the server rendered it
    messages.ts                   # `serverMessage` — a store derived from `t` over the core's renderServerMessage
    kit.ts                        # `langsys-js-svelte/kit` entry — syncNavigation() (afterNavigate), hydrateFromServer()
    kit/server.ts                 # `langsys-js-svelte/kit/server` — createLangsysHandle(): the core's request scope per request, with the request's own credentials when given
    kit/seed.ts                   # the global the server writes a request's hydration seed to, and hydrateFromServer() reads
    preprocess/
        index.ts                  # `langsys-js-svelte/preprocess` — langsysPreprocess(), the build-time transform (VAR-6)
        naming.ts                 # Svelte AST → the core's expression shape; names come from the core's derivePlaceholderNames
    components/
        Translate.svelte          # tree path (renderBlock/registerBlock) when the transform ran; else the vanilla DOM Translate, register: false
        Phrase.svelte             # the same two paths over the vanilla Phrase rich-text handler
        RenderedNodes.svelte      # writes prepared nodes as Svelte-owned elements, for an `__ls` the build handed no `render` snippet
        transform.ts              # the `__ls` prop's type, param normalisation, `prepareNodes`, and the category a fallback block hands its units
        DontTranslate.svelte      # pure glue — emits translate="no"; no vanilla handler behind it
```

That's the entire surface. Every other concern — HTTP, missing-token registration, persistence, SSR strategies, the proxy/lookup/interpolation logic, block rendering and placeholder naming — lives in `langsys-js-typescript`.

## How the wrapping works

1. **`LangsysApp.init({ UserLocaleStore: writable })`** — `LangsysApp` is a **Proxy over the core singleton** (`index.ts`, handler in `proxy-handler.ts`), not a wrapper class. `init` is one of exactly two overrides: it accepts a Svelte `Writable<string>` and adapts it via `adaptStore` (in `adapters.ts`) to the base SDK's `Signal<string>` contract (Svelte writables expose `subscribe/set/update` — the adapter synthesizes `.get()` via `svelte/store`'s `get` helper). `setWriteGrant` is the other. Every other member forwards to the core, bound to it, so a member the core gains later is exposed without anyone remembering to list it.

2. **`t` as a Svelte store** — the underlying `tSignal` from `langsys-js-typescript` is a `Signal<TFunction>` that re-emits a fresh closure on every translations/locale change. `Signal` structurally satisfies Svelte's `Readable<T>` contract (subscribe-fires-immediately semantics), so we re-export it under the type `Readable<TFunction>` with no runtime wrapping. `$t('Phrase', 'Cat')` works because:
    - `$t` unboxes the store, returning the current `TFunction`
    - The function is called with `('Phrase', 'Cat')`, returning the current translation
    - Reactivity comes from the store re-emitting → the template re-runs `$t(...)`

3. **`<Translate>` / `<Phrase>`** — two paths.
    - **With the transform** (`langsysPreprocess()` in svelte.config.js), the build hands the component its content as a `BlockNode` tree in the `__ls` prop: every `{expression}` a VAR-3 marker pair (`{comment:'ls:NAME'}`, value, `{comment:'/ls'}`) with the typed value in `params`; a `<Phrase>` or `<Translate>` nested in a block names its own values and carries its own `params` on its host's node; handlers and non-text attributes beside it in `dyn`, by pre-order element index; and `render`, a recursive snippet the build declares once in that file. The component calls the core's `renderBlock` (server and browser), merges `dyn` back by `source` index (`prepareNodes` in `transform.ts`), and writes the nodes through `render`: the elements are then created in the component the block is written in, so they carry its scoped-style class. RenderedNodes writes them only for an `__ls` without `render`. It calls `registerBlock` on the server inside the request scope, and after mount in the browser.
    - **Without it, or for a block the transform marks as a fallback** (`__ls = { fallback }`), the vanilla `Translate`/`Phrase` class is constructed in an `$effect` with `register: false`: it translates from the catalog and registers nothing (VAR-7), because Svelte's compiled output interleaves variables with text the runtime cannot separate. `warnUnregistered` gives a debug notice naming the transform, beside the core's own for `register: false`.

## Public API

```typescript
// Main entry point — wraps init to accept Writable, delegates everything else
LangsysApp.init({ projectid, key, UserLocaleStore, baseLocale?, apiUrl?, requireCredentials?, debug?, ssrTokenStrategy?, legacyKeys?, messagesCategory?, messagesPreviousCategory?, initialTranslations?, initialTranslationsLocale?, writeGrant? })
LangsysApp.setWriteGrant(grant)  // async — re-authorizes so the server re-evaluates the session
LangsysApp.t                     // current TFunction (snapshot — not reactive on its own)
LangsysApp.getCountries() / getCurrencies() / getDialCodes() / getLocales*() / ...
LangsysApp.detectPreferredLocale(acceptLanguageHeader?, supportedLocales?)
LangsysApp.refresh()
LangsysApp.translationsLoadingPromise

// Reactive stores (Svelte Readable<T>)
t                                // Readable<TFunction> — read with $t('Phrase', 'Cat', params?)
currentlyLoadedLocale            // Signal<string>      — readable as $store, and WRITABLE
sTranslations                    // Signal<iCategories>  — readable as $store, and WRITABLE
writeEnabled                     // Readable<boolean | undefined> — tri-state, and READ-ONLY:
                                 // the one store wrapped rather than re-exported, so unlike the
                                 // two above it is genuinely not writable. undefined = not known yet

// Components
<Translate category? previousCategory? custom_id? label? tag? class? params? children />
<Phrase category? previousCategory? params? tag? class? children />   // one markup-bearing sentence kept whole
<DontTranslate tag? class? children />                     // never translated (translate="no")

// Build-time transform (optional, svelte.config.js): langsys-js-svelte/preprocess
langsysPreprocess({ from?, warn? })   // {expr} inside <Translate>/<Phrase> → {name} placeholder + typed param;
                                      // $t(`…${x}`) → $t('…{x}…', cat, { x }). Without it, write %name% + params.

// SvelteKit (optional peer @sveltejs/kit ^2.10.0)
syncNavigation()                      // langsys-js-svelte/kit — once in the root layout; notifyNavigation() after each navigation
hydrateFromServer()                   // langsys-js-svelte/kit — hooks.client.ts `init`: the served seed in place before hydration
createLangsysHandle({ locale, catalog?, credentials?, match?, seed?, storage? })
                                      // langsys-js-svelte/kit/server — hooks.server.ts `handle`: a request scope per request

// Also from the main entry
notifyNavigation(), canonicalizeLocale(), LangsysConfigurationError   // the core's, by reference
inCategory(), isCategoryRef()          // the core's (MOVE-1): $t(phrase, inCategory('New', { previousCategory: 'Old' }))
serverMessage                         // Readable store: $serverMessage(entry) renders a server message entry
renderServerMessage(), resolveServerMessages()                        // the core's, by reference
OVERRIDDEN_MEMBERS                    // the LangsysApp members whose behaviour differs from the core's docs

// Direct API client access (vanilla — no Svelte concerns)
LangsysAppAPI

// Types — all sourced from langsys-js-typescript, re-exported for ergonomic imports
iLangsysInitConfig (the Svelte-flavored one — UserLocaleStore is Writable<string>)
iLangsysResponse, iCategories, iTranslations, iContentBlock, iCountry, iCountryDialCode, iCountryList,
iCurrency, iCurrencyList, iLanguageName, iLocaleData, iLocaleDefault, iLocaleFlat, iProject,
TFunction, TranslationParams, ParamPrimitive, ExtractParamKeys, ParamsFor, TArgs
WriteGrant (base-SDK union), WriteGrantSource (that union plus a Svelte store)
ApiCredentials, ServerMessage, ResolveServerMessagesOptions, Signal, TStore, CategoryRef, CategoryMoveOptions
LangsysHandleOptions (/kit/server), LangsysPreprocessOptions and LangsysPreprocessorGroup (/preprocess)
```

**`writeEnabled` is the one store NOT re-exported by reference.** Everything else (`t`,
`currentlyLoadedLocale`, `sTranslations`) is the base signal itself, so no code here sits
in the catalog-miss path — which is what lets this package be _excluded_ from an
investigation rather than merely defended. `writeEnabled` is wrapped in `src/lib/stores.ts`
because reading the live signal during hydration is a mismatch hazard specific to
SvelteKit: a universal `load` re-runs on the client and is awaited _before_ mount, so
`await LangsysApp.init()` in a load resolves authorization before the first client render.
The wrapper changes only _when_ the value is observable, never what it is. See
`src/lib/stores.test.ts`.

## Commit conventions

**Do not add `Co-Authored-By:` or `Claude-Session:` trailers to commits in this repo.** Fleet
convention across the Langsys SDKs; the history here should read as the project's, not as a
record of which tool produced it. Applies to every commit, including WIP.

## Conformance

`CONFORMANCE.md` maps this binding to the published SDK behaviour spec
(`langsys2:docs/sdk-spec.mdx`), rule id → grade → evidence. Two norms are load-bearing and easy
to erode:

- **Nothing mock-evidenced grades `implemented`** (CONF-2). This repo's integration suite is
  `live` — real browser, real base SDK, real API — which is why its rows can reach that grade.
  If the suite is ever doubled, the grades move down with it.
- **Every `delegated` row states a non-zero count for the control that would have found
  participation.** "We found nothing" is worthless unless the same search demonstrably finds
  something where it does live. `node _dev_/delegation-probe.mjs --check` enforces it: one
  pattern per rule id, comments stripped on both sides, binding 0 and core above 0.
- **The file's shape is machine-checked, so keep it canonical.** Header rows
  `| **Spec revision read** | … blob <sha> |` and `| **Profiles** | … |`; one table headed
  `| Rule | Status | Tier | Evidence |`; one row per spec rule id, never a family row.
  `node _dev_/conformance-summary.mjs --check` reads the ids out of the cited blob. Re-derive the
  blob with `git ls-tree` on every write — never carry it. `CONFORMANCE.md` is in
  `.prettierignore` on purpose: Prettier pads every row to the widest evidence cell.
- **Contract evidence is an SDK test clone** (CONF-2), a real Langsys API seeded before each run
  from `_dev_/contract/seeds/`, reached through `contract-fixture/forwarder.mjs`, vendored
  byte-exact from langsys-js-typescript and cited by tree id; never edit or reformat it. Each case
  has projects of its own (`_dev_/contract/cases.mjs`; `make-seeds.mjs --check` after any change),
  and reads what the API accepted back through its routes. The `/fixture` testbed reaches the
  forwarder through the dev server's `/__fx` proxy (it sends no CORS headers). A run reseeds the
  clone for every SDK, so it goes under `test-suite-lock run -- …`. A clause that something is
  never sent is read at the transport seam (`_dev_/e2e/seam.mjs`). Mutations run in a copy of the
  tree on another port, after that copy passes unmutated, each on cases fresh from a reseed: mutants
  on cases of their own share one.
- **Delegated rows cite the core row's grade**, and `delegation-probe.mjs --check` compares it with
  the resolved core checkout's CONFORMANCE.md. Verify against a clean build of the core SHA you
  cite, not the shared checkout, which may carry another lane's uncommitted work.
- **Tier records the evidence for the property the rule governs**, not whether a double appears
  in a test: `live` only where the API's answer decides the property; `n/a (pure)` for in-process
  behaviour, artifact inspection with a control, and meta-rules; `delegated` rows take `-`.

## Essential commands

- `npm run dev` — Vite dev server with the demo at `src/routes/+page.svelte`. Needs `.env` with `VITE_LANGSYS_PROJECT_ID` and `VITE_LANGSYS_API_KEY` (see `.env.example`).
- `npm run check` — `svelte-kit sync && svelte-check --tsconfig ./tsconfig.json`. Should be clean before any commit.
- `npm run package` — `svelte-kit sync && svelte-package && publint`. Builds to `dist/`. `publint` should report "All good!" — the dep is the published npm `langsys-js-typescript`, so there is no `file:` dep to warn about.
- `npm run test` — Vitest: the unit suite, no network. The contract suites, the transport seam and the browser harnesses are in `_dev_/LOCAL-TESTING.md`.
- `npm run lint` / `npm run format` — Prettier + ESLint.

## Local development setup

This package depends on the **published** `langsys-js-typescript` from npm (a caret range, `^0.7.4` today), exactly as an end user would — never a `file:`/symlink/`npm link` dep. A local link has bitten us before (a stale local build silently shadowing the real package), so the dependency stays de-linked at all times.

To pick up base-SDK changes:

```bash
cd ../langsys-js-typescript
npm run build         # rebuild dist/
# release it as its own repository does, then back here:
cd ../langsys-js-svelte
npm install langsys-js-typescript@latest   # or bump the range in package.json
npm run check                              # picks up the new types
```

If you ever must test an unpublished base-SDK build locally, do it in a throwaway checkout and **revert before committing** — never commit a `file:` dep. Consumers must always resolve the real npm version.

## Release & publishing

Every push to `main` is released (spec REL-2) by `.github/workflows/publish.yml`, once CI passes on it, through npm **trusted publishing** (OIDC), and announced in Langsys Logs (REL-1). There is no npm token anywhere: not in the repo, in CI secrets, or on a maintainer's machine. Nobody releases by hand: a release is a merge.

One run per push, the whole run with its CI waiting in one queue (`concurrency: { group: ${{ github.event_name == 'push' && 'release' || github.run_id }}, queue: max }` on the workflow), never cancelled, so merges release in the order they reached `main`:

1. **CI:** the release workflow calls `ci.yml` (`workflow_call`), which runs on its own only for pull requests and other branches, so a merge runs it once.
2. **Version and notes** (`bash _dev_/release.sh plan`), from the merge's markers, as the Langsys API's deploys read them. A merge is read through its pull request (`gh api repos/<owner>/<repo>/commits/<sha>/pulls`, matched on `merge_commit_sha`, the job holding `pull-requests: read`): GitHub writes the description into the merge commit wrapped at 72 columns, so the run reads the description itself when it equals the commit's body with spaces, tabs and line ends removed, and a line of it is a marker line only when the body holds it too. Only a commit whose body holds a marker line is looked up; the subject line is read as it is. A description edited after its merge fails the run on HEAD (put it back and re-run) and reads as the body on an earlier merge; a failed lookup fails the run. A marker counts only on a line of nothing but markers. `[version:X.Y.Z]` releases that version, `[bump:none]` releases nothing, `[bump:major]`, `[bump:minor]` and `[bump:patch]` bump the last version, the highest `vX.Y.Z` tag in the repository, and no marker gives a patch. The merge decides, and only when it holds no version marker do the commits since the last tag. An unknown version marker (`[Bump:Minor]` and `[ bump:minor]` among them), or two different `[version:]`, fails the run, and so does a version not above the last tag and every version npm lists. The notes are the pull request's description when the merge holds `[deploy_summary]`, else the commit subjects since the last tag. `[skip notification]` leaves the release unannounced.
3. **Build:** `npm ci`, the version stamped into `package.json` and `skill/SKILL.md`'s frontmatter (`release.sh stamp`), `npm run package`, `node _dev_/skill-gate.mjs`. The version lives only in its tag: on `main` both files say `0.0.0`, and the workflow commits nothing.
4. **Publish** (`release.sh publish`): `npm publish --provenance` in the `npm-publish` environment, then the tag `vX.Y.Z` on the merge and its GitHub release with the notes, made with the workflow's own token.
5. **Announce:** the post to the Langsys Logs channel in Mattermost by the `langsys` bot (`_dev_/announce-release.sh`, with the repository secrets `MATTERMOST_BASE_URL`, `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`), laid out as the Langsys API's deploy notice: `##### langsys-js-svelte - :rocket: Release vX.Y.Z successful`, then `Version`, `Registry`, `Release notes` and `Duration` (seconds since the run's start, read with `actions: read`) lines, then `**Changes:**` and the notes. A failed post warns and never fails the release.

A run that fails posts a failure notice to the same channel from the `report-failure` job (`announce-release.sh --failed`, `:rotating_light:` with `Failed at` and the run), whatever `[skip notification]` says, unless the merge carries `[bump:none]`. A merge that a later release already holds releases nothing and stays green. Until the last version's tag is on a commit holding `_dev_/release.sh`, which is until the first release made on a push to `main`, every push's HEAD must carry `[version:X.Y.Z]` or `[bump:none]`.

On a pull request the workflow prints the version and notes its merge would release, read from the description, and releases nothing; it fails a marker line over 72 characters, which the merge commit would hold split. Run by hand (`workflow_dispatch`), with a tag or for the latest release, it prints the post that release makes, and publishes and posts nothing. The repository merges only with merge commits, which carry the pull request's title and description (`PR_TITLE`, `PR_BODY`); squash and rebase merging are off. `CHECK_GITHUB_SETTINGS=1 node --test _dev_/release.test.mjs`, run by hand as an admin, reads those settings back with the `npm-publish` environment's rule for `main`.

**PR/push gate:** `ci.yml` runs `lint`, `check` and `test`, the release post's test (`node --test _dev_/announce-release.test.mjs`) and its dry run on the latest release, the release test (`node --test _dev_/release.test.mjs`), and the CHANGELOG coverage check. The coverage check covers versions up to 4.1.0, the last released by hand; every later version's notes are its GitHub release. After `package` it runs the docs-API coverage check and the skill check.

A run that fails before its publish releases nothing, and the next merge counts from the same tag. Re-running a run whose merge carries its tag publishes only what npm lacks, makes the GitHub release only if it is missing, and posts again; it never publishes a version npm lacks below one it lists. `_dev_/PUBLISHING.md` has the whole flow.

The three trust-handshake strings must stay in sync, or CI will fail at the publish step:

- GitHub Environment name: `npm-publish`
- npm trusted publisher config: Environment name `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish`

The environment allows deployments from `main`, where the release runs.

Both workflows install the same npm major (`npm install -g npm@12`), so a pull request's CI runs the npm that publishes. Change the major in both together; OIDC publishing needs npm 11.5.1 or later.

## When making changes

- **`sTranslations` / `currentlyLoadedLocale` are writable, process-global signals, and `README-SSR.md` documents writing to them.** Seeding them synchronously in a layout component body is what makes `$t()` resolve during SSR — measured clean at 400 concurrent requests, because Svelte's default server renderer completes a page in one uninterrupted synchronous pass. That safety is narrower than it looks: seeding anywhere that `await`s before rendering (a `hooks.server.js` hook, an async server module) bled 70/80 requests into the wrong language, and `compilerOptions.experimental.async` switches Svelte to a renderer that yields mid-tree, which removes the guarantee entirely. Do not restate or extend that guidance without re-measuring — the numbers are in the CHANGELOG for 3.6.11 and 3.6.13.

- **Docs that ship:** `README.md`, `README-SSR.md`, `skill/`, and the `src/lib/**` JSDoc go into the npm tarball (the JSDoc is what IDE hover shows); `CHANGELOG.md` is GitHub-only. `README-SSR.md` is listed in `files` — it did not ship before 3.6.15, which left `README.md` pointing at a document installed users did not have, and the failed-fetch reset rule reachable only from GitHub. A fix to a shipped doc only reaches npmjs.com on publish.

- **The agent skill in `skill/` changes in the same commit as the behaviour it describes.** It is a
  child of the core's `langsys-typescript` skill, which ships in `langsys-js-typescript` from 0.7.1:
  it states only what Svelte changes, never a core rule, and names the core file for anything the
  binding passes through, as `node_modules/langsys-js-typescript/skill/<file>.md`.
  `node _dev_/skill-gate.mjs`, after `npm run package`, holds every name, option, prop and path it
  uses to the build, the core and the tarball, compiles each Svelte example and runs it through the
  transform, and checks the preamble against `skill/preamble.md`; each check has a planted defect
  it must report. langsys-skill's `skill-contract --source=<this repo>/skill` compares `SKILL.md`'s marked
  preamble with the entry skill's template.
- **Do not reimplement base-SDK behavior here.** API client, lookup logic, missing-token flow, persistence, SSR strategies all belong in `langsys-js-typescript`. If you need to extend any of that, the change goes in the base package and we re-export.
- **Keep `<Translate>` and `<Phrase>` to glue.** Rendering, registration and tokenizing are the core's (`renderBlock`, `registerBlock`, the vanilla classes); placeholder names are the core's `derivePlaceholderNames`. What is Svelte's is the AST → tree mapping in `src/lib/preprocess` and rendering the result as Svelte elements. Don't fork the tokenizer or the naming here.
- **On the server, `<Translate>` and `<Phrase>` register only inside a request scope**
  (`currentRequestScope()`), which sends the block after the response. Outside one there is nothing
  to send it: the block registers from the browser after hydration, and the core would report the
  server call as misplaced (`server-registration.test.ts` counts that notice).
- **`hydrateFromServer()` passes the whole seed** as `seedCatalog`'s third argument: its blocks
  and phrases, marked collected, are what keeps the client from sending them again.
- **The testbed applies the transform per path**, in `vite.config.ts` (`varTransform`): `/fixture/var`, `/fixture/gate10` and `src/ssr-measure/var` only, so every other route keeps measuring the package without it.
- **Type re-exports go through `index.ts`.** Consumers shouldn't have to reach into `langsys-js-typescript` for routine types.
- **`t`'s reactivity story** depends on the base SDK re-emitting a fresh `TFunction` closure on every translations/locale change. If you find templates not re-rendering after a locale change, look at the `tSignal` subscriber wiring in `langsys-js-typescript`'s `Translations` class — not here.

## Testing approach

Vitest with default SvelteKit-package config runs the unit suite (`npm test -- --run`, no network). The contract suites run against the SDK test clone and the E2E harnesses in a real browser; `_dev_/LOCAL-TESTING.md` lists every suite and how to run it, and `CONFORMANCE.md`'s Suites row gives their current counts. A fix comes with a test that fails without it.
