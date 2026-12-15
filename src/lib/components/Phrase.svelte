<script lang="ts">
    /**
     * Phrase — one markup-bearing sentence, kept whole.
     *
     * Use inside (or outside) <Translate> so a run with inline markup is ONE translatable phrase —
     * e.g. so a count stays next to the noun it pluralizes:
     *
     *   <Phrase category="ProductCard">Based on {reviewCount} <strong>reviews</strong></Phrase>
     *
     * With `langsysPreprocess()` in the `preprocess` list this registers
     * `Based on {review_count} {m0o}reviews{m0c}` once, with the count as a typed param, and
     * renders through the core's `renderBlock` on the server as in the browser. The inline markup
     * never reaches the translator: it becomes neutral `m<N>o`/`m<N>c` tokens and the real
     * elements are rebuilt at render.
     *
     * Without the transform, or when the build cannot read the phrase, the vanilla `Phrase` handler
     * translates the rendered DOM after mount and registers nothing (VAR-7). A name written
     * explicitly — `%n%` with `params={{ n }}` — works on both paths. The host carries the core's
     * `PHRASE_MARKER_ATTR`, so a wrapping <Translate> leaves it to this component.
     */
    import {
        PHRASE_MARKER_ATTR,
        currentRequestScope,
        Phrase as VanillaPhrase,
        registerBlock,
        renderBlock,
        tSignal,
        warnUnregistered,
        warnUnrenderedBlock,
        type BlockNode,
        type ParamPrimitive,
    } from 'langsys-js-typescript';
    import type { Snippet } from 'svelte';
    import { onDestroy } from 'svelte';
    import RenderedNodes from './RenderedNodes.svelte';
    import { NO_TRANSFORM, blockCategory, paramsOf, prepareNodes, unitParams, type TransformOutput } from './transform.js';

    interface Props {
        class?: string;
        tag?: string;
        category?: string;
        /**
         * The category this phrase was registered under before it moved to `category` (MOVE-1):
         * `''` for none. Its translations follow it instead of being made again, and until the
         * catalog holds it under `category` the previous one's renders. Never part of its key.
         */
        previousCategory?: string | null;
        params?: Record<string, ParamPrimitive>;
        children: Snippet;
        /** Written by `langsysPreprocess()`; never by hand. */
        __ls?: TransformOutput;
    }

    let {
        class: clazz = '',
        tag = 'span',
        category: named = '',
        previousCategory: namedPrevious = undefined,
        params = {},
        children,
        __ls = undefined,
    }: Props = $props();

    // Inside a block that falls back, the block's category unless this one names its own (VAR-6),
    // and with it the block's previous category (MOVE-1).
    // A component's transform output never changes after it is created.
    // svelte-ignore state_referenced_locally
    const inBlock = blockCategory(
        __ls,
        () => named,
        () => namedPrevious
    );
    const unit = $derived(inBlock());
    const category = $derived(unit.category);
    const previous = $derived(unit.previousCategory === undefined || unit.previousCategory === null ? {} : { previousCategory: unit.previousCategory });

    /**
     * The skip marker, spread so the attribute NAME comes from the core rather
     * than being restated here. `Translate`/`tokenizeElement` skip a marked
     * subtree via `isPhraseMarked()`, which reads the core's own constant — so a
     * hardcoded literal that drifted from it would stop this host being skipped,
     * and the markup-bearing run would be tokenized in pieces. That is precisely
     * the split `<Phrase>` exists to prevent, and it would fail silently.
     */
    const markerAttr = { [PHRASE_MARKER_ATTR]: '' };

    /**
     * SRV-1's sanctioned fallback, reported. On the server this component holds its children only
     * as a render function, and the core's block renderer takes a node tree, not the HTML a render
     * function produces; so the block is served as source and translated after mount. The core
     * reports that once per process per reason.
     */
    /**
     * A block whose only dynamic parts are `{@html}` insertions: raw HTML is content, not a
     * variable (VAR-7), so the DOM path registers it as it does any page's text.
     */
    const rawHtml = $derived(__ls !== undefined && 'content' in __ls);

    // A component's transform output never changes after it is created.
    // svelte-ignore state_referenced_locally
    if (!(__ls && 'tree' in __ls)) {
        if (!rawHtml) warnUnregistered(__ls && 'fallback' in __ls ? `svelte-fallback: ${__ls.fallback}` : NO_TRANSFORM);
        if (typeof window === 'undefined') warnUnrenderedBlock(rawHtml ? 'raw-html' : 'variable');
    }

    /**
     * With the transform, the phrase is a tree whose root is this host, marked, so the core renders
     * it as one rich phrase (`m0o`…`m0c` for its inline markup) on the server as in the browser.
     */
    const tree = $derived<BlockNode[] | undefined>(
        __ls && 'tree' in __ls ? [{ tag, attrs: { ...markerAttr, ...(clazz ? { class: clazz } : {}) }, children: unitParams(__ls.tree) }] : undefined
    );
    // The host is element 0 of the tree, so the build's entries start at 1.
    const dyn = $derived(__ls && 'tree' in __ls ? [null, ...__ls.dyn] : []);
    const options = $derived({ category, ...previous, params: paramsOf(__ls && 'tree' in __ls ? __ls.params : undefined, params) });
    const root = $derived.by(() => {
        if (!tree) return undefined;
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- reading the store is the dependency: re-render on every catalog or locale change
        $tSignal;
        const node = renderBlock(tree, options).nodes[0];
        return node && 'tag' in node ? node : undefined;
    });
    const nodes = $derived(root ? prepareNodes(root.children, dyn) : []);
    // Declared in the component the phrase is written in, so its elements take that component's scoped styles.
    const render = $derived(__ls && 'tree' in __ls ? __ls.render : undefined);

    let host = $state<HTMLElement>();
    let instance: VanillaPhrase | undefined;

    $effect(() => {
        if (!host || tree || instance) return;
        instance = new VanillaPhrase(host, { category, ...previous, params, register: rawHtml });
    });

    // On the server, inside the request scope, which sends it after the response (SRV-3).
    // svelte-ignore state_referenced_locally
    // On the server, only inside a request scope (`createLangsysHandle`), which records the block
    // and sends it after the response. Outside one there is nothing to send it: the block registers
    // from the browser after hydration, and the core would only report the call as misplaced.
    if (tree && typeof window === 'undefined' && currentRequestScope()) void registerBlock(tree, options);

    $effect(() => {
        if (!host || !tree) return;
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- re-register on every catalog change
        $tSignal;
        // The promise is left unhandled on purpose: it rejects only under `requireCredentials` with
        // no credentials (WIRE-4), Svelte has no lifecycle that takes a promise, and an unhandled
        // rejection is how the core surfaces that.
        void registerBlock(tree, { ...options, host });
    });

    // Re-render when params change (e.g. a changed count) after mount.
    $effect(() => {
        const next = params;
        if (instance) instance.setParams(next);
    });

    onDestroy(() => {
        instance?.destroy();
        instance = undefined;
    });
</script>

{#if root}
    <svelte:element this={root.tag} {...root.attrs} bind:this={host}
        >{#if render}{@render render(nodes)}{:else}<RenderedNodes {nodes} />{/if}</svelte:element
    >
{:else}
    <svelte:element this={tag} {...markerAttr} class={clazz} bind:this={host}>
        {@render children?.()}
    </svelte:element>
{/if}
