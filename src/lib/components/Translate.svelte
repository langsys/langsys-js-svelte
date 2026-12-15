<script lang="ts">
    /**
     * Translate — a content block.
     *
     * With `langsysPreprocess()` (from `langsys-js-svelte/preprocess`) in the `preprocess` list, the build
     * hands this component its content as a node tree, every interpolation a named placeholder
     * (VAR-6). The block is then rendered through the core's `renderBlock` — on the server as in the
     * browser, so served HTML is already translated and stamped with the block's id — and
     * registered once as `Hello {name}` with the value as a param, never as `Hello Ana`.
     *
     * Without the transform, or for a block it could not read (an `{#each}`, a component), the
     * vanilla `Translate` class from langsys-js-typescript translates the rendered DOM after mount
     * and registers nothing (VAR-7): Svelte writes a variable straight into the DOM, and nothing
     * at runtime can tell it from the text around it. One debug notice says so.
     */
    import {
        CONTENT_BLOCK_MARKER_ATTR,
        currentRequestScope,
        Translate as VanillaTranslate,
        registerBlock,
        renderBlock,
        tSignal,
        warnUnregistered,
        warnUnrenderedBlock,
        type ParamPrimitive,
    } from 'langsys-js-typescript';
    import type { Snippet } from 'svelte';
    import { onDestroy } from 'svelte';
    import RenderedNodes from './RenderedNodes.svelte';
    import { NO_TRANSFORM, blockCategory, paramsOf, prepareNodes, unitParams, type TransformOutput } from './transform.js';

    interface Props {
        class?: string;
        tag?: string;
        label?: string;
        category?: string;
        /**
         * The category this block was registered under before it moved to `category` (MOVE-1):
         * `''` for none. Its translations follow it instead of being made again, and until the
         * catalog holds the block under `category` the previous one's renders. Never part of its id.
         */
        previousCategory?: string | null;
        custom_id?: string;
        params?: Record<string, ParamPrimitive>;
        children: Snippet;
        /** Written by `langsysPreprocess()`; never by hand. */
        __ls?: TransformOutput;
    }

    let {
        class: clazz = '',
        tag = 'translate',
        label = '',
        category: named = '',
        previousCategory: namedPrevious = undefined,
        custom_id = '',
        params = undefined,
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

    const tree = $derived(__ls && 'tree' in __ls ? unitParams(__ls.tree) : undefined);
    const dyn = $derived(__ls && 'tree' in __ls ? __ls.dyn : []);
    // A param the app names itself wins over the build's.
    const options = $derived({
        category,
        ...previous,
        label,
        params: paramsOf(__ls && 'tree' in __ls ? __ls.params : undefined, params),
        ...(custom_id ? { id: custom_id } : {}),
    });
    const rendered = $derived.by(() => {
        if (!tree) return null;
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- reading the store is the dependency: re-render on every catalog or locale change
        $tSignal;
        return renderBlock(tree, options);
    });
    const nodes = $derived(rendered ? prepareNodes(rendered.nodes, dyn) : []);
    // Declared in the component the block is written in, so its elements take that component's scoped styles.
    const render = $derived(__ls && 'tree' in __ls ? __ls.render : undefined);

    /**
     * MARK-1 on the vanilla path. There the id is derived by the core's DOM tokenizer in the
     * browser, so the served host carries an id only when the app supplies `custom_id`.
     */
    const stamp = $derived(custom_id ? { [CONTENT_BLOCK_MARKER_ATTR]: custom_id } : {});

    /**
     * A block whose only dynamic parts are `{@html}` insertions: raw HTML is content, not a
     * variable (VAR-7), so the DOM path registers it as it does any page's text.
     */
    const rawHtml = $derived(__ls !== undefined && 'content' in __ls);

    // The notices, once per process per reason, silent with debug off.
    // A component's transform output never changes after it is created.
    // svelte-ignore state_referenced_locally
    if (!tree) {
        if (!rawHtml) warnUnregistered(__ls && 'fallback' in __ls ? `svelte-fallback: ${__ls.fallback}` : NO_TRANSFORM);
        if (typeof window === 'undefined') warnUnrenderedBlock(rawHtml ? 'raw-html' : 'variable');
    }

    let host = $state<HTMLElement>();
    let instance: VanillaTranslate | undefined;

    $effect(() => {
        if (!host || tree || instance) return;
        instance = new VanillaTranslate(host, { category, ...previous, custom_id, label, params, register: rawHtml });
    });

    // Re-render when params change (e.g. a changed count) after mount.
    $effect(() => {
        const next = params;
        if (instance) instance.setParams(next);
    });

    // On the server, the tree path registers inside the request scope, which sends it after the
    // response (SRV-3) and marks it collected in the seed, so the client does not send it again.
    // svelte-ignore state_referenced_locally
    // On the server, only inside a request scope (`createLangsysHandle`), which records the block
    // and sends it after the response. Outside one there is nothing to send it: the block registers
    // from the browser after hydration, and the core would only report the call as misplaced.
    if (tree && typeof window === 'undefined' && currentRequestScope()) void registerBlock(tree, options);

    // In the browser it registers what it renders — again on each catalog change, as the core asks.
    $effect(() => {
        if (!host || !tree) return;
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- re-register on every catalog change
        $tSignal;
        // The promise is left unhandled on purpose: it rejects only under `requireCredentials` with
        // no credentials (WIRE-4), Svelte has no lifecycle that takes a promise, and an unhandled
        // rejection is how the core surfaces that.
        void registerBlock(tree, { ...options, host });
    });

    onDestroy(() => {
        instance?.destroy();
        instance = undefined;
    });
</script>

{#if rendered}
    <svelte:element this={tag} {...rendered.hostAttrs} class={clazz} bind:this={host}
        >{#if render}{@render render(nodes)}{:else}<RenderedNodes {nodes} />{/if}</svelte:element
    >
{:else}
    <svelte:element this={tag} {...stamp} class={clazz} bind:this={host}>
        {@render children?.()}
    </svelte:element>
{/if}
