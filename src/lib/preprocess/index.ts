/**
 * `langsys-js-svelte/preprocess` — the build-time transform (VAR-6). Optional, enabled by one line:
 *
 *     // svelte.config.js (SvelteKit 2, or Svelte with Vite)
 *     import { langsysPreprocess } from 'langsys-js-svelte/preprocess';
 *     export default { preprocess: [vitePreprocess(), langsysPreprocess()] };
 *
 *     // vite.config.js (SvelteKit 3, which has no svelte.config.js)
 *     export default { plugins: [sveltekit({ preprocess: [vitePreprocess(), langsysPreprocess()] })] };
 *
 * Svelte compiles a template into code that writes each variable straight into the DOM, so at
 * runtime nothing separates `Hello ` from the `Ana` that followed it. The source still does. This
 * preprocessor reads every `<Translate>` and `<Phrase>` in it and hands the component the block as
 * a node tree, each interpolation marked as a named variable (VAR-2, VAR-3), with the values as
 * params. The component then renders the block through the core's `renderBlock` — on the server
 * too — and registers `Hello {name}` once for every user, never `Hello Ana`.
 *
 * `$t(\`Hello ${user.name}\`)` is rewritten the same way, to `$t('Hello {name}', …, { name })`.
 *
 * A block the tree cannot express — an `{#each}`, a component, a directive — is marked as a
 * fallback: it renders as before, from the catalog, and registers nothing (VAR-7). The build
 * reports each one, and each value it could not name. A block whose only dynamic parts are
 * `{@html}` insertions is content, not a variable, and is marked to register as the DOM holds it.
 *
 * Put it LAST in the list: it reads the markup other preprocessors produce.
 */
import { parse } from 'svelte/compiler';
import MagicString from 'magic-string';
import { CONTENT_BLOCK_MARKER_ATTR, PHRASE_MARKER_ATTR, TRANSLATABLE_ATTRIBUTES, isTranslationExcluded } from 'langsys-js-typescript/pure';
import { assignNames, type Expr, type Occurrence } from './naming.js';

export interface LangsysPreprocessOptions {
    /**
     * Module specifiers the components and `t` are imported from. A `<Translate>` imported from
     * anywhere else is someone else's component and is left alone.
     */
    from?: readonly string[];
    /** Receives each build warning. Defaults to `console.warn`. */
    warn?: (message: string) => void;
}

/** What a `preprocess` list (`svelte.config.js`, or Kit 3's `sveltekit({ preprocess })`) accepts; restated so the entry has no type dependency on it. */
export interface LangsysPreprocessorGroup {
    name: string;
    markup(input: { content: string; filename?: string }): { code: string; map: unknown } | undefined;
}

// The AST as Svelte's parser produces it, read loosely: this module only walks it.
interface Node {
    type: string;
    start: number;
    end: number;
    [key: string]: unknown;
}
type Fragment = { nodes: Node[] };

const TRANSLATABLE = new Set<string>(TRANSLATABLE_ATTRIBUTES);
// A button's value, and a submit or button input's, is a label the core reads as text: its
// VALUE_TRANSLATABLE_ELEMENTS and VALUE_TRANSLATABLE_INPUT_TYPES, which no entry exports.
const VALUE_ELEMENTS = new Set(['button']);
const VALUE_INPUT_TYPES = new Set(['submit', 'button']);
/** TypeScript wrappers around an expression that leave its value as written. */
const TS_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);

/** Elements the tree renderer cannot reproduce faithfully: another namespace, or raw text. */
const OPAQUE_ELEMENTS = new Set(['svg', 'math', 'script', 'style', 'textarea', 'template']);

/** What makes a block a fallback, and why, for the build warning. */
class Fallback extends Error {
    constructor(
        message: string,
        readonly why = 'which the build cannot read'
    ) {
        super(message);
    }
}

type AttrPart = string | { id: number; expr: Expr };
type IR =
    | { k: 'text'; data: string }
    | { k: 'var'; id: number; expr: Expr }
    | {
          k: 'el';
          tag: string;
          attrs: Array<{ name: string; value: true | AttrPart[] }>;
          dyn: Array<{ name: string; parts: Array<string | Expr> }>;
          children: IR[];
          /** A nested `<Phrase>` or `<Translate>` that names its values on its own and renders with its own params. */
          unit?: Unit;
      }
    | { k: 'if'; branches: Array<{ test: Expr | null; body: IR[] }> };

export function langsysPreprocess(options: LangsysPreprocessOptions = {}): LangsysPreprocessorGroup {
    const from = new Set(options.from ?? ['langsys-js-svelte']);
    const warn = options.warn ?? ((message: string) => console.warn(message));
    return {
        name: 'langsys',
        markup({ content, filename }) {
            if (![...from].some((f) => content.includes(f))) return undefined;
            let ast: { fragment: Fragment; instance?: { content: Node }; module?: { content: Node } };
            try {
                ast = parse(content, { modern: true }) as unknown as typeof ast;
            } catch {
                return undefined; // not ours to report: the compiler will
            }
            const out = new Transform(content, filename ?? '(unknown)', ast, from, warn);
            if (!out.run()) return undefined;
            return { code: out.s.toString(), map: out.s.generateMap({ hires: true, source: filename }) };
        },
    };
}

class Transform {
    readonly s: MagicString;
    private readonly locals = new Map<string, 'Translate' | 'Phrase' | 'DontTranslate'>();
    private tStore: string | null = null;
    /** Every `$t(\`…${x}…\`)` call, by start offset. */
    private readonly tCalls = new Map<number, Node>();
    /** Fallback blocks that hand their category to units read on their own inside them, by key. */
    private readonly scopes: Scope[] = [];
    /** Their keys' names start with this, which no name in the file does. */
    private readonly keyPrefix: string;
    /** The snippet that writes a block's rendered nodes in this component, named as no name in the file is. */
    private readonly renderName: string;
    /** A block hands it `render`, so the file declares it. */
    private renders = false;
    /** Snippets the module script exports, and those they render: they reach only what it declares. */
    private readonly exported = new Set<string>();
    /** Inside an exported snippet. */
    private inModule = 0;
    private changed = false;

    constructor(
        private readonly content: string,
        private readonly filename: string,
        private readonly ast: { fragment: Fragment; instance?: { content: Node }; module?: { content: Node } },
        private readonly from: ReadonlySet<string>,
        private readonly warn: (message: string) => void
    ) {
        this.s = new MagicString(content);
        let prefix = '__lsScope';
        while (content.includes(prefix)) prefix += '_';
        this.keyPrefix = prefix;
        let render = '__lsNodes';
        while (content.includes(render)) render += '_';
        this.renderName = render;
    }

    run(): boolean {
        for (const script of [this.ast.instance, this.ast.module]) {
            for (const statement of ((script?.content as { body?: Node[] })?.body ?? []) as Node[]) {
                if (statement.type !== 'ImportDeclaration' || !this.from.has((statement.source as { value: string }).value)) continue;
                for (const spec of statement.specifiers as Array<{ type: string; imported?: { name: string }; local: { name: string } }>) {
                    const imported = spec.imported?.name;
                    if (imported === 'Translate' || imported === 'Phrase' || imported === 'DontTranslate') this.locals.set(spec.local.name, imported);
                    if (imported === 't') this.tStore = `$${spec.local.name}`;
                }
            }
        }
        if (this.locals.size === 0 && !this.tStore) return false;
        for (const statement of ((this.ast.module?.content as { body?: Node[] })?.body ?? []) as Node[]) {
            if (statement.type !== 'ExportNamedDeclaration' || statement.declaration) continue;
            for (const spec of statement.specifiers as Array<{ local: { name: string } }>) this.exported.add(spec.local.name);
        }
        // A top-level snippet an exported one renders is exportable only while it, too, reaches
        // nothing of the instance.
        const snippets = new Map(this.ast.fragment.nodes.filter((n) => n.type === 'SnippetBlock').map((n) => [(n.expression as Node).name as string, n]));
        for (const name of this.exported) {
            const snippet = snippets.get(name);
            // A name its parameters bind hides a top-level snippet of the same name; their default
            // values are read where the snippet is called, outside it.
            const { bound, defaults } = parameters(snippet?.parameters);
            const refs = [...[...identifiers(snippet?.body)].filter((ref) => !bound.has(ref)), ...identifiers(defaults)];
            for (const ref of refs) if (snippets.has(ref)) this.exported.add(ref);
        }

        if (this.tStore) this.collectTCalls(this.ast as unknown as Node);
        // Outermost calls only: a nested one is rewritten inside its parent's code.
        for (const call of this.outermost([...this.tCalls.values()], 0, this.content.length)) {
            this.s.overwrite(call.start, call.end, this.tCall(call));
            this.changed = true;
        }
        this.visit(this.ast.fragment.nodes);
        this.declareScopes();
        if (this.renders) this.s.append(this.renderSnippet());
        return this.changed;
    }

    /**
     * The snippet a block writes its rendered nodes with, declared at the top level of this component
     * so that its elements are this component's: Svelte gives them its scoped-style class, as it gives
     * the ones written here. It reaches nothing of the instance, so an exported snippet may use it.
     */
    private renderSnippet(): string {
        const name = this.renderName;
        const ts = [this.ast.instance, this.ast.module].some((script) =>
            ((script as (Node & { attributes?: Node[] }) | undefined)?.attributes ?? []).some(
                (a) => a.name === 'lang' && Array.isArray(a.value) && (a.value as Node[]).some((v) => v.data === 'ts')
            )
        );
        return (
            `\n{#snippet ${name}(nodes${ts ? ': any[]' : ''})}{#each nodes as n, i (i)}{#if 'text' in n}{n.text}` +
            `{:else if n.void}<svelte:element this={n.tag} {...n.attrs} />` +
            `{:else}<svelte:element this={n.tag} {...n.attrs}>{@render ${name}(n.children)}</svelte:element>{/if}{/each}{/snippet}\n`
        );
    }

    /**
     * Each key a fallback block provides its category under is an object of the component
     * instance, so a unit reads the block it is written in, in the instance that wrote it, whatever
     * renders around it: another component's block, or another instance of this one. A snippet the
     * module script exports has no instance, and reaches only what that script declares: its keys
     * are declared there.
     */
    private declareScopes(): void {
        const declare = (scopes: Scope[]) => `const ${scopes.map((scope) => `${scope.key} = {}`).join(', ')};`;
        const used = this.scopes.filter((scope) => scope.used);
        const inModule = used.filter((scope) => scope.module);
        const inInstance = used.filter((scope) => !scope.module);
        if (inModule.length) this.s.appendLeft((this.ast.module as Node & { content: Node }).content.end, `\n${declare(inModule)}\n`);
        if (!inInstance.length) return;
        const instance = this.ast.instance as (Node & { content: Node }) | undefined;
        if (instance) this.s.appendLeft(instance.content.end, `\n${declare(inInstance)}\n`);
        else this.s.prepend(`<script>${declare(inInstance)}</script>\n`);
    }

    // ------------------------------------------------------------------
    // Blocks
    // ------------------------------------------------------------------

    /**
     * Finds the units to transform. `scope` is the block whose fallback is being walked: its own
     * units take its category. Nothing inside an exclusion — a `<DontTranslate>`, or an element its
     * author excludes — is read, units included; `inside` names the one being walked.
     */
    private visit(nodes: readonly Node[] | undefined, scope?: Scope, inside?: string): void {
        for (const node of nodes ?? []) {
            const kind = node.type === 'Component' ? this.locals.get(node.name as string) : undefined;
            if ((kind === 'Translate' || kind === 'Phrase') && !inside) {
                this.block(node, kind, scope);
                continue; // a nested block is part of this one, or of its fallback
            }
            if (kind === 'Translate' || kind === 'Phrase') this.unread(node, inside!);
            const exclusion = kind === 'DontTranslate' ? 'a <DontTranslate>' : this.exclusion(node);
            const exported = node.type === 'SnippetBlock' && this.exported.has((node.expression as Node).name as string);
            if (exported) this.inModule++;
            for (const key of ['fragment', 'consequent', 'alternate', 'body', 'fallback', 'pending', 'then', 'catch']) {
                this.visit((node[key] as Fragment | null | undefined)?.nodes, scope, inside ?? exclusion);
            }
            if (exported) this.inModule--;
        }
    }

    /** Adds an attribute to a component's opening tag. */
    private attribute(node: Node, code: string): void {
        const attributes = node.attributes as Node[];
        const at = attributes.length ? attributes[attributes.length - 1].end : node.start + 1 + (node.name as string).length;
        this.s.appendLeft(at, ` ${code}`);
        this.changed = true;
    }

    /**
     * An element its author excludes, named for the warning. One whose exclusion an expression
     * decides is taken as one: whatever it holds may be excluded at runtime, so nothing in it is read.
     */
    private exclusion(node: Node): string | undefined {
        if (node.type !== 'RegularElement' && node.type !== 'SvelteElement') return undefined;
        const excluded = excludes(node);
        if (typeof excluded === 'string') return `a <${node.name} ${excluded}={…}>`;
        return excluded ? `an excluded <${node.name}>` : undefined;
    }

    /** A unit inside an exclusion: its content is never read, so it registers nothing (VAR-7). */
    private unread(node: Node, inside: string): void {
        if ((node.attributes as Node[]).some((a) => a.name === '__ls')) return;
        this.warn(`${this.where(node)}: <${node.name}> is inside ${inside}, whose content is never read. It registers nothing (VAR-7).`);
        this.attribute(node, `__ls={{ fallback: ${JSON.stringify(`place inside ${inside}`)} }}`);
    }

    private block(node: Node, kind: 'Translate' | 'Phrase', scope?: Scope): void {
        const attributes = node.attributes as Node[];
        if (attributes.some((a) => a.name === '__ls')) return;
        const staticProp = (name: string) => {
            const a = attributes.find((x) => x.type === 'Attribute' && x.name === name);
            const v = a?.value;
            return Array.isArray(v) && v.every((p: Node) => p.type === 'Text') ? v.map((p: Node) => p.data as string).join('') : undefined;
        };
        // A unit read on its own inside a block's fallback is in that block: at runtime it takes the
        // block's category, as it would inside it, unless it names one (VAR-6). Here the category is
        // known only when it is written as text.
        const own = staticProp('category');
        const at = attributes.findIndex((a) => a.type === 'Attribute' && a.name === 'category');
        // A spread after it decides it at runtime, as an expression does.
        const computed = attributes.some((a, i) => (a.type === 'SpreadAttribute' && i > at) || (i === at && own === undefined));
        const category = computed ? '' : own || scope?.text || '';
        // The category the block moved from (MOVE-1), as far as the build knows it: a string, or
        // `undefined` for no move. It is never part of what the build derives (MOVE-2); it only
        // decides whether a nested unit naming one moved with the block. `null` is "decided at
        // runtime": a value written as an expression, a spread after it, or a category that is.
        const ownPrevious = staticProp('previousCategory');
        const atPrevious = attributes.findIndex((a) => a.type === 'Attribute' && a.name === 'previousCategory');
        const previousComputed =
            computed || attributes.some((a, i) => (a.type === 'SpreadAttribute' && i > atPrevious) || (i === atPrevious && ownPrevious === undefined));
        // In the enclosing block's category, named or not, it takes the block's move (MOVE-1).
        const inherits = (!own || own === scope?.text) && atPrevious < 0;
        const previous = previousComputed
            ? null
            : inherits && scope
              ? scope.previous
              : ownPrevious === undefined || ownPrevious === category
                ? undefined
                : ownPrevious;
        const explicitParams = attributes.find((a) => a.type === 'Attribute' && a.name === 'params');

        if (scope) scope.used = true;
        const within = scope ? `, in: ${scope.key}` : '';
        const inject = (code: string) => this.attribute(node, `__ls={{ ${code}${within} }}`);

        const occurrences: Occurrence[] = [];
        const explicit = new Set<string>();
        const spreads: Expr[] = [];
        this.explicitKeys(explicitParams, explicit);
        // The host is one of the unit's elements: a name written in its class is taken, as on a nested host.
        const hostClass = attributes.find((a) => a.type === 'Attribute' && a.name === 'class')?.value;
        if (Array.isArray(hostClass)) for (const p of hostClass as Node[]) if (p.type === 'Text') takeWritten(p.data as string, explicit);
        let ir: IR[];
        try {
            ir = this.children((node.fragment as Fragment).nodes, {
                occurrences,
                explicit,
                spreads,
                ids: { next: 0 },
                phrase: kind === 'Phrase',
                category,
                previous,
                raw: false,
                pre: false,
            });
        } catch (e) {
            if (!(e instanceof Fallback)) throw e;
            if (rawHtmlOnly((node.fragment as Fragment).nodes)) {
                // Raw HTML is content, not a variable (VAR-7): a CMS field inserted with {@html} is
                // text to translate, and the page's DOM reader registers it.
                inject(`content: 'raw-html'`);
                return;
            }
            this.warn(`${this.where(node)}: <${node.name}> keeps a ${e.message}, ${e.why}. It renders from the catalog and registers nothing (VAR-7).`);
            // A block inside it that the build can read is a block of its own: the core's walk of
            // this one leaves a marked host to that block (MARK-4). The units read so take this
            // block's category from a context it provides under a key of its own.
            const inner: Scope = { key: `${this.keyPrefix}${this.scopes.length}`, text: category, previous, used: false, module: this.inModule > 0 };
            this.scopes.push(inner);
            this.visit((node.fragment as Fragment).nodes, inner);
            inject(`fallback: ${JSON.stringify(e.message)}${inner.used ? `, scope: ${inner.key}` : ''}`);
            return;
        }
        trimEdges(ir);

        // Each unit names its values among themselves (VAR-2): the block's own, and each unit nested in
        // it, which renders with its own params, so it keys as it does standing alone.
        const names = new Map<number, string>();
        for (const unit of [{ occurrences, explicit, spreads }, ...unitsIn(ir)]) {
            const named = assignNames(unit.occurrences, unit.explicit);
            for (const [id, name] of named.names) names.set(id, name);
            for (const id of named.unnameable) {
                const { expr } = unit.occurrences.find((o) => o.id === id)!;
                this.warn(
                    `${this.where(expr as unknown as Node)}: {${this.source(expr)}} has no name to derive, so it registers as {${names.get(id)}}. Name it: write %name% and pass it in params.`
                );
            }
        }
        const g = new Gen(this, names);
        const params = g.ownParams(ir, spreads);
        inject(`tree: ${g.tree(ir)}, dyn: ${g.dyn(ir)}, params: ${params}, render: ${this.renderName}`);
        this.renders = true;
    }

    private explicitKeys(attribute: Node | undefined, into: Set<string>): void {
        const value = attribute?.value as Node | undefined;
        this.writtenKeys(value && !Array.isArray(value) && value.type === 'ExpressionTag' ? (value.expression as Node) : undefined, into);
    }

    /** The keys an object literal writes out, through any TypeScript cast: each is a name the developer chose. */
    private writtenKeys(expr: Node | undefined, into: Set<string>): void {
        while (expr && TS_WRAPPERS.has(expr.type)) expr = expr.expression as Node;
        if (expr?.type !== 'ObjectExpression') return;
        for (const p of expr.properties as Node[]) {
            const k = p.type === 'Property' && !p.computed ? (p.key as Node) : undefined;
            if (k?.type === 'Identifier') into.add(k.name as string);
            else if (k?.type === 'Literal') into.add(String(k.value));
        }
    }

    private children(nodes: readonly Node[], ctx: Ctx): IR[] {
        const out: IR[] = [];
        for (const n of nodes) {
            switch (n.type) {
                case 'Text': {
                    const data = ctx.pre ? (n.data as string) : (n.data as string).replace(/[ \t\r\n\f]+/g, ' ');
                    takeWritten(data, ctx.explicit);
                    out.push({ k: 'text', data });
                    break;
                }
                case 'Comment':
                    break;
                case 'ExpressionTag': {
                    // Marked inside a <DontTranslate> too: the core leaves the element out of the
                    // unit, a phrase keying it as one empty markup pair, renders its content as
                    // given, and stores a block's value there as its {NAME} (TOK-1, VAR-3).
                    const expr = n.expression as Expr;
                    out.push({ k: 'var', id: this.occur(ctx, expr), expr });
                    break;
                }
                case 'RegularElement':
                    out.push(this.element(n, ctx));
                    break;
                case 'IfBlock':
                    out.push({ k: 'if', branches: this.branches(n, ctx) });
                    break;
                case 'KeyBlock':
                    out.push(...this.children((n.fragment as Fragment).nodes, ctx));
                    break;
                case 'Component':
                    out.push(this.nested(n, ctx));
                    break;
                default:
                    throw new Fallback(describe(n));
            }
        }
        return out;
    }

    private branches(n: Node, ctx: Ctx): Array<{ test: Expr | null; body: IR[] }> {
        const out: Array<{ test: Expr | null; body: IR[] }> = [{ test: n.test as Expr, body: this.children((n.consequent as Fragment).nodes, ctx) }];
        const alt = (n.alternate as Fragment | null)?.nodes ?? [];
        if (alt.length === 1 && alt[0].type === 'IfBlock' && alt[0].elseif) out.push(...this.branches(alt[0], ctx));
        else out.push({ test: null, body: this.children(alt, ctx) });
        return out;
    }

    private element(n: Node, outer: Ctx): IR {
        const tag = n.name as string;
        if (OPAQUE_ELEMENTS.has(tag)) throw new Fallback(`<${tag}>`);
        // Inside an exclusion the element is excluded whatever its own attribute says.
        const excluded = outer.raw || excludes(n);
        if (typeof excluded === 'string') throw new Fallback(`${excluded}={…}`, 'which decides at runtime whether the element is translated');
        // An author's exclusion is read as a <DontTranslate>: the element and all it holds.
        const ctx = excluded ? { ...outer, raw: true } : outer;
        const attrs: Array<{ name: string; value: true | AttrPart[] }> = [];
        const dyn: Array<{ name: string; parts: Array<string | Expr> }> = [];
        for (const a of n.attributes as Node[]) {
            if (a.type !== 'Attribute') throw new Fallback(describe(a));
            const name = a.name as string;
            const value = a.value as true | Node | Node[];
            if (value === true) {
                attrs.push({ name, value: true });
                continue;
            }
            const parts = Array.isArray(value) ? value : [value];
            const inUnit = !ctx.raw && !ctx.phrase;
            const reads = name.toLowerCase() === 'value' ? readsValue(n) : false;
            if (inUnit && reads === undefined && parts.some((p) => p.type === 'Text' && /\S/.test(p.data as string)))
                throw new Fallback(`<${tag} type={…}>`, 'which decides at runtime whether its value is translated');
            // A name written in any attribute is taken, as in the text, so the caller's params never
            // replace the unit's own value. A block reads the text of an attribute a translator reads
            // as a token; a phrase copies its elements' attributes as they are.
            for (const p of parts) if (p.type === 'Text') takeWritten(p.data as string, ctx.explicit);
            const token = (TRANSLATABLE.has(name.toLowerCase()) || reads === true) && inUnit;
            if (parts.every((p) => p.type === 'Text')) {
                attrs.push({ name, value: [parts.map((p) => p.data as string).join('')] });
            } else if (token && parts.some((p) => p.type === 'Text' && /\S/.test(p.data as string))) {
                // Text with a variable in it, in an attribute a translator reads: placeholders.
                attrs.push({
                    name,
                    value: parts.map((p) => {
                        if (p.type === 'Text') return p.data as string;
                        const expr = p.expression as Expr;
                        return { id: this.occur(ctx, expr), expr };
                    }),
                });
            } else {
                // A value, a handler, a class: carried beside the tree, not part of the text.
                dyn.push({ name, parts: parts.map((p) => (p.type === 'Text' ? (p.data as string) : (p.expression as Expr))) });
            }
        }
        const inner = { ...ctx, pre: ctx.pre || tag === 'pre' };
        const children = this.children((n.fragment as Fragment).nodes, inner);
        if (!inner.pre) trimEdges(children);
        return { k: 'el', tag, attrs, dyn, children };
    }

    /**
     * A `<Phrase>`, `<Translate>` or `<DontTranslate>` inside the block becomes its marked element:
     * the core renders a nested phrase host as its rich phrase and a nested block host as a block
     * of its own (MARK-4), each under its own id.
     */
    private nested(n: Node, ctx: Ctx): IR {
        const kind = this.locals.get(n.name as string);
        if (!kind) throw new Fallback(`component <${n.name}>`);
        const attrs: Array<{ name: string; value: true | AttrPart[] }> = [];
        const dyn: Array<{ name: string; parts: Array<string | Expr> }> = [];
        let tag = kind === 'Translate' ? 'translate' : 'span';
        let customId = '';
        // Inside a block, a nested <Phrase> or <Translate> is a unit of its own: it names its values
        // on its own and renders with its own params (VAR-2). Inside a phrase it is part of the
        // phrase, which reads everything under its host; inside an exclusion it is never read.
        const unit: Unit | undefined = kind !== 'DontTranslate' && !ctx.phrase && !ctx.raw ? { occurrences: [], explicit: new Set(), spreads: [] } : undefined;
        const own: Ctx = unit ? { ...ctx, ...unit, phrase: kind === 'Phrase' } : ctx;
        for (const a of n.attributes as Node[]) {
            if (a.type !== 'Attribute') throw new Fallback(`${describe(a)} on <${n.name}>`);
            const value = a.value as true | Node | Node[];
            const parts = value === true ? [] : Array.isArray(value) ? value : [value];
            const isStatic = parts.every((p) => p.type === 'Text');
            const text = parts.map((p) => (p.data as string) ?? '').join('');
            if (a.name === 'tag' && isStatic) tag = text;
            else if (a.name === 'class') {
                for (const p of parts) if (p.type === 'Text') takeWritten(p.data as string, own.explicit);
                if (isStatic) attrs.push({ name: 'class', value: [text] });
                else dyn.push({ name: 'class', parts: parts.map((p) => (p.type === 'Text' ? (p.data as string) : (p.expression as Expr))) });
            } else if (a.name === 'category' && isStatic && (text === '' || text === ctx.category)) continue;
            // A nested unit in the block's category moved with it, and the core gives it the
            // block's previous category (MOVE-1); one naming the same previous category says so, and
            // in a block that did not move, one naming the category itself names no move. Any other
            // is a move of its own, which a nested host cannot carry: the block falls back.
            else if (
                a.name === 'previousCategory' &&
                kind !== 'DontTranslate' &&
                isStatic &&
                ((typeof ctx.previous === 'string' && text === ctx.previous) || (ctx.previous === undefined && text === ctx.category))
            )
                continue;
            else if (a.name === 'custom_id' && kind === 'Translate' && isStatic) customId = text;
            else if (a.name === 'params' && kind !== 'DontTranslate' && !Array.isArray(value) && value !== true) {
                this.explicitKeys(a, own.explicit);
                own.spreads.push(value.expression as Expr);
            } else throw new Fallback(`${a.name} on <${n.name}>`);
        }
        if (kind === 'DontTranslate') {
            attrs.push({ name: 'translate', value: ['no'] }, { name: 'data-ls-dont-translate', value: [''] });
            return { k: 'el', tag, attrs, dyn, children: this.children((n.fragment as Fragment).nodes, { ...ctx, raw: true }) };
        }
        // A nested block is declared (an empty marker) or, with an app-supplied id, identified by it.
        attrs.unshift(kind === 'Translate' ? { name: CONTENT_BLOCK_MARKER_ATTR, value: [customId] } : { name: PHRASE_MARKER_ATTR, value: [''] });
        // The core reads the host by its marker: a phrase reads everything under it, a nested block
        // too, and nothing inside a <DontTranslate> is read, a nested <Phrase> included.
        const children = this.children((n.fragment as Fragment).nodes, own);
        trimEdges(children);
        return { k: 'el', tag, attrs, dyn, children, unit };
    }

    // ------------------------------------------------------------------
    // `$t` template literals
    // ------------------------------------------------------------------

    private collectTCalls(root: Node): void {
        const seen = new WeakSet<object>();
        const walk = (value: unknown): void => {
            if (!value || typeof value !== 'object' || seen.has(value)) return;
            seen.add(value);
            if (Array.isArray(value)) return value.forEach(walk);
            const node = value as Node;
            if (node.type === 'CallExpression' && (node.callee as Node).type === 'Identifier' && (node.callee as Node).name === this.tStore) {
                const first = (node.arguments as Node[])[0];
                if (first?.type === 'TemplateLiteral' && (first.expressions as Node[]).length > 0) this.tCalls.set(node.start, node);
            }
            for (const [k, v] of Object.entries(node)) if (k !== 'loc' && k !== 'metadata') walk(v);
        };
        walk(root);
    }

    private tCall(call: Node): string {
        const [template, ...rest] = call.arguments as Node[];
        const [second, third] = rest;
        const quasis = template.quasis as Array<{ value: { cooked: string | null } }>;
        if (quasis.some((q) => q.value.cooked === null)) return this.content.slice(call.start, call.end);
        // The core reads an object second argument (`null` included) as the params and anything else
        // as the category. Literals are decided here: an object literal whose keys are all written,
        // or a string. Anything else — a variable, a spread, a call — is decided when the call runs.
        const literalObject = (n: Node | undefined) =>
            n?.type === 'ObjectExpression' && (n.properties as Node[]).every((p) => p.type === 'Property' && !p.computed);
        const literalString = (n: Node) =>
            (n.type === 'Literal' && typeof n.value === 'string') || (n.type === 'TemplateLiteral' && (n.expressions as Node[]).length === 0);
        const kind =
            rest.length === 0
                ? 'none'
                : rest.length === 1 && literalObject(second)
                  ? 'params'
                  : literalString(second) && (rest.length === 1 || (rest.length === 2 && literalObject(third)))
                    ? 'category'
                    : 'runtime';
        const exprs = template.expressions as Expr[];
        const occurrences = exprs.map((expr, id) => ({ id, expr }));
        // Every key an object literal argument writes is taken, whichever way the call is decided,
        // so the registered phrase does not depend on the rest of the call; so is a name written in
        // the template's text, which the caller's params fill.
        const explicit = new Set<string>();
        for (const arg of rest) this.writtenKeys(arg, explicit);
        for (const q of quasis) takeWritten(q.value.cooked!, explicit);
        const { names, unnameable } = assignNames(occurrences, explicit);
        for (const id of unnameable) {
            const { expr } = occurrences[id];
            this.warn(`${this.where(expr as unknown as Node)}: \${${this.source(expr)}} has no name to derive, so it registers as {${names.get(id)}}.`);
        }
        const phrase = JSON.stringify(quasis.map((q, i) => q.value.cooked + (i < exprs.length ? `{${names.get(i)}}` : '')).join(''));
        const derived = [...new Map(occurrences.map((o) => [names.get(o.id)!, this.code(o.expr)])).entries()].map(([n, c]) => `${JSON.stringify(n)}: (${c})`);
        // A literal's keys are taken names, so a derived name never meets one.
        const withParams = (literal: Node | undefined) => `{ ${[...derived, ...(literal ? [`...(${this.code(literal)})`] : [])].join(', ')} }`;
        const callee = this.content.slice((call.callee as Node).start, (call.callee as Node).end);
        if (kind === 'none') return `${callee}(${phrase}, undefined, ${withParams(undefined)})`;
        if (kind === 'params') return `${callee}(${phrase}, ${withParams(second)})`;
        if (kind === 'category') return `${callee}(${phrase}, ${this.code(second)}, ${withParams(third)})`;
        // The store, then the template's values, then the other arguments, read in the call's order:
        // all three are arguments here, so an `await` or `yield` in one stays in the caller, and the
        // store is read before it. The template's values win over params of the same name; the other
        // arguments reach the core as written, spreads included.
        //
        // An object is the params unless it is a category ref from `inCategory()` (MOVE-1), which the
        // core tells apart by the brand it sets under the registry symbol `langsys.category`, so a
        // ref from any copy of the core is one. Read as params, the ref would be spread into them
        // and the phrase registered with no category.
        const args = rest.map((a) => (a.type === 'SpreadElement' ? `...(${this.code(a.argument as Node)})` : `(${this.code(a)})`)).join(', ');
        return (
            `((__lsT, __lsV, __lsA, ...__lsR) => typeof __lsA === 'object' && !(__lsA && __lsA[Symbol.for('langsys.category')] === true) ` +
            `? __lsT(${phrase}, { ...__lsA, ...__lsV }) : __lsT(${phrase}, __lsA, { ...__lsR[0], ...__lsV }))(${callee}, ${withParams(undefined)}, ${args})`
        );
    }

    // ------------------------------------------------------------------
    // Source helpers
    // ------------------------------------------------------------------

    /** An expression's source, with any `$t` call inside it rewritten. */
    code(expr: Expr | Node): string {
        const { start, end } = expr as Node;
        let out = '';
        let at = start;
        for (const call of this.outermost([...this.tCalls.values()], start, end)) {
            if (call.start === start && call.end === end) return this.tCall(call);
            out += this.content.slice(at, call.start) + this.tCall(call);
            at = call.end;
        }
        return out + this.content.slice(at, end);
    }

    private outermost(calls: Node[], start: number, end: number): Node[] {
        const inside = calls.filter((c) => c.start >= start && c.end <= end).sort((a, b) => a.start - b.start);
        const out: Node[] = [];
        for (const c of inside) if (!out.some((o) => c.start >= o.start && c.end <= o.end)) out.push(c);
        return out;
    }

    private source(expr: Expr): string {
        const { start, end } = expr as unknown as Node;
        return this.content.slice(start, end);
    }

    /** Records an expression as the block's next occurrence; the core names it (VAR-2). */
    private occur(ctx: Ctx, expr: Expr): number {
        const id = ctx.ids.next++;
        ctx.occurrences.push({ id, expr, excluded: ctx.raw });
        return id;
    }

    private where(node: Node): string {
        const before = this.content.slice(0, node.start);
        const line = before.split('\n').length;
        return `${this.filename}:${line}:${node.start - before.lastIndexOf('\n')}`;
    }
}

/** A block whose fallback is being walked: its context key's name, and its category when written as text. */
interface Scope {
    key: string;
    text: string;
    /** The category it moved from when written as text, `undefined` for none, `null` when decided at runtime (MOVE-1). */
    previous: string | null | undefined;
    /** A unit was read inside it, so it provides the context. */
    used: boolean;
    /** Declared in the module script: the block is in a snippet it exports. */
    module: boolean;
}

/** The values one unit names among themselves: a block's own, or those of a unit nested in it. */
interface Unit {
    occurrences: Occurrence[];
    explicit: Set<string>;
    spreads: Expr[];
}

interface Ctx extends Unit {
    /** One id space for every value in the block, nested units included. */
    ids: { next: number };
    /** The unit being read is a phrase: it reads everything under its host, a nested block too. */
    phrase: boolean;
    category: string;
    /** The block's previous category, as `Scope.previous` (MOVE-1). */
    previous: string | null | undefined;
    /** Inside an exclusion: its text makes no token, its attributes are carried as values, and no unit is read. */
    raw: boolean;
    pre: boolean;
}

/** Code for the component: the tree, the values beside it, and the params. */
class Gen {
    constructor(
        private readonly t: Transform,
        private readonly names: Map<number, string>
    ) {}

    tree(list: IR[]): string {
        return `[${list.flatMap((n) => this.node(n)).join(', ')}]`;
    }

    private node(n: IR): string[] {
        switch (n.k) {
            case 'text':
                return [JSON.stringify({ text: n.data })];
            case 'var':
                // VAR-3's tree form: the value between the pair, named.
                return [
                    JSON.stringify({ comment: `ls:${this.names.get(n.id)}` }),
                    `{ text: String((${this.t.code(n.expr)}) ?? '') }`,
                    JSON.stringify({ comment: '/ls' }),
                ];
            case 'el': {
                const attrs = n.attrs.map(
                    ({ name, value }) =>
                        `${JSON.stringify(name)}: ${value === true ? 'true' : JSON.stringify(value.map((p) => (typeof p === 'string' ? p : `{${this.names.get(p.id)}}`)).join(''))}`
                );
                const own = n.unit ? `, params: ${this.ownParams(n.children, n.unit.spreads)}` : '';
                return [`{ tag: ${JSON.stringify(n.tag)}, attrs: { ${attrs.join(', ')} }, children: ${this.tree(n.children)}${own} }`];
            }
            case 'if':
                return [`...(${this.conditional(n.branches, (body) => this.tree(body), '[]')})`];
        }
    }

    /** One entry per element, in the tree's pre-order, so an element's `source` indexes it. */
    dyn(list: IR[]): string {
        return `[${list.flatMap((n) => this.dynOf(n)).join(', ')}]`;
    }

    private dynOf(n: IR): string[] {
        if (n.k === 'el') {
            const own = n.dyn.length
                ? `{ ${n.dyn.map(({ name, parts }) => `${JSON.stringify(name)}: ${parts.length === 1 && typeof parts[0] !== 'string' ? `(${this.t.code(parts[0])})` : '`' + parts.map((p) => (typeof p === 'string' ? p.replace(/[`\\$]/g, '\\$&') : `\${(${this.t.code(p)}) ?? ''}`)).join('') + '`'}`).join(', ')} }`
                : 'null';
            return [own, ...n.children.flatMap((c) => this.dynOf(c))];
        }
        if (n.k === 'if') return [`...(${this.conditional(n.branches, (body) => this.dyn(body), '[]')})`];
        return [];
    }

    params(list: IR[]): string {
        return list.flatMap((n) => this.paramsOf(n)).join(', ');
    }

    /** A unit's params: its own values, then a `params` it is handed, which win. */
    ownParams(list: IR[], spreads: Expr[]): string {
        return `{ ${[this.params(list), ...spreads.map((e) => `...(${this.t.code(e)})`)].filter(Boolean).join(', ')} }`;
    }

    private paramsOf(n: IR): string[] {
        const entry = (id: number, expr: Expr) => `${JSON.stringify(this.names.get(id))}: (${this.t.code(expr)})`;
        if (n.k === 'var') return [entry(n.id, n.expr)];
        // A nested unit's values are its own params, not the enclosing unit's.
        if (n.k === 'el' && n.unit) return [];
        if (n.k === 'el')
            return [
                ...n.attrs.flatMap((a) => (a.value === true ? [] : a.value.flatMap((p) => (typeof p === 'string' ? [] : [entry(p.id, p.expr)])))),
                ...n.children.flatMap((c) => this.paramsOf(c)),
            ];
        if (n.k === 'if') return [`...(${this.conditional(n.branches, (body) => `{ ${this.params(body)} }`, '{}')})`];
        return [];
    }

    private conditional(branches: Array<{ test: Expr | null; body: IR[] }>, of: (body: IR[]) => string, none: string): string {
        let out = '';
        for (const b of branches) {
            if (b.test === null) return out + of(b.body);
            out += `(${this.t.code(b.test)}) ? ${of(b.body)} : `;
        }
        return out + none;
    }
}

/** The units nested in a block's tree, at any depth. */
function unitsIn(list: IR[]): Unit[] {
    return list.flatMap((n) =>
        n.k === 'el' ? [...(n.unit ? [n.unit] : []), ...unitsIn(n.children)] : n.k === 'if' ? n.branches.flatMap((b) => unitsIn(b.body)) : []
    );
}

/**
 * True when a block's only dynamic parts are `{@html}` insertions: static text and elements with
 * static attributes around them, and nothing Svelte interpolates.
 */
function rawHtmlOnly(nodes: readonly Node[]): boolean {
    let html = false;
    const ok = (list: readonly Node[]): boolean =>
        list.every((n) => {
            if (n.type === 'Text' || n.type === 'Comment') return true;
            if (n.type === 'HtmlTag') return (html = true);
            if (n.type !== 'RegularElement') return false;
            const attrs = n.attributes as Node[];
            const staticAttrs = attrs.every(
                (a) => a.type === 'Attribute' && (a.value === true || (Array.isArray(a.value) && (a.value as Node[]).every((p) => p.type === 'Text')))
            );
            return staticAttrs && ok((n.fragment as Fragment).nodes);
        });
    return ok(nodes) && html;
}

/** Svelte drops the whitespace a block or an element opens and closes with; the tree does too. */
function trimEdges(ir: IR[]): void {
    const first = ir[0];
    if (first?.k === 'text') first.data = first.data.replace(/^\s+/, '');
    const last = ir[ir.length - 1];
    if (last?.k === 'text') last.data = last.data.replace(/\s+$/, '');
    for (let i = ir.length - 1; i >= 0; i--) if (ir[i].k === 'text' && (ir[i] as { data: string }).data === '') ir.splice(i, 1);
}

/**
 * Whether an element is its author's exclusion, as the core reads one (`translate="no"`,
 * `data-notrans`), or the name of the attribute that decides it at runtime.
 */
function excludes(n: Node): boolean | string {
    const attributes = new Map<string, true | Node[]>();
    for (const a of n.attributes as Node[]) {
        if (a.type !== 'Attribute') continue;
        const value = a.value as true | Node | Node[];
        attributes.set((a.name as string).toLowerCase(), value === true ? true : Array.isArray(value) ? value : [value]);
    }
    const dynamic = ['translate', 'data-notrans'].filter((name) => {
        const value = attributes.get(name);
        return value !== undefined && value !== true && !value.every((p) => p.type === 'Text');
    });
    // Read with the attributes written as text: one of them may exclude it whatever the other holds.
    const written = (name: string) => attributes.has(name) && !dynamic.includes(name);
    const text = (name: string) => {
        const value = attributes.get(name.toLowerCase());
        return !written(name.toLowerCase()) ? null : value === true ? '' : (value as Node[]).map((p) => p.data as string).join('');
    };
    if (isTranslationExcluded({ tagName: n.name as string, getAttribute: text, hasAttribute: (name) => written(name.toLowerCase()) })) return true;
    return dynamic[0] ?? false;
}

/**
 * Whether the core reads an element's `value` as text to translate, as it does a button's and a
 * submit or button input's; `undefined` when an expression decides the input's type.
 */
function readsValue(n: Node): boolean | undefined {
    const tag = (n.name as string).toLowerCase();
    if (VALUE_ELEMENTS.has(tag)) return true;
    if (tag !== 'input') return false;
    const type = (n.attributes as Node[]).find((a) => a.type === 'Attribute' && (a.name as string).toLowerCase() === 'type');
    const value = type?.value as true | Node | Node[] | undefined;
    if (value === undefined || value === true) return false;
    const parts = Array.isArray(value) ? value : [value];
    if (!parts.every((p) => p.type === 'Text')) return undefined;
    return VALUE_INPUT_TYPES.has(
        parts
            .map((p) => p.data as string)
            .join('')
            .toLowerCase()
    );
}

/**
 * The names written in a unit's text or a `$t` template's: the developer's, so taken (VAR-2). A
 * `%name%`, and the core's own `{name}` or the name an ICU argument opens with, which markup holds
 * as text only through a character reference (`&lbrace;name&rbrace;`).
 */
function takeWritten(text: string, into: Set<string>): void {
    for (const m of text.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)%/g)) into.add(m[1]);
    for (const m of text.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,}]/g)) into.add(m[1]);
}

/** The names a snippet's parameters bind, and their default values. */
function parameters(patterns: unknown, bound = new Set<string>(), defaults: Node[] = []): { bound: Set<string>; defaults: Node[] } {
    for (const pattern of (Array.isArray(patterns) ? patterns : [patterns]) as Array<Node | null | undefined>) {
        if (!pattern) continue;
        if (pattern.type === 'Identifier') bound.add(pattern.name as string);
        else if (pattern.type === 'AssignmentPattern') {
            parameters(pattern.left, bound, defaults);
            defaults.push(pattern.right as Node);
        } else if (pattern.type === 'RestElement') parameters(pattern.argument, bound, defaults);
        else if (pattern.type === 'ArrayPattern') parameters(pattern.elements, bound, defaults);
        else if (pattern.type === 'ObjectPattern') {
            for (const p of pattern.properties as Node[]) {
                if (p.type === 'RestElement') parameters(p.argument, bound, defaults);
                else {
                    parameters(p.value, bound, defaults);
                    if (p.computed) defaults.push(p.key as Node);
                }
            }
        }
    }
    return { bound, defaults };
}

/** The TypeScript nodes that hold a value. Every other one is a type, wherever it sits: an annotation, a return type, type arguments. */
const TS_VALUES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSInstantiationExpression']);

/** Every name a subtree refers to, for finding the snippets it renders: a property's name or a type is not one. */
function identifiers(root: unknown, into = new Set<string>()): Set<string> {
    if (!root || typeof root !== 'object') return into;
    if (Array.isArray(root)) {
        for (const item of root) identifiers(item, into);
        return into;
    }
    const node = root as Node;
    if (typeof node.type === 'string' && node.type.startsWith('TS') && !TS_VALUES.has(node.type)) return into;
    if (node.type === 'Identifier') into.add(node.name as string);
    for (const [key, value] of Object.entries(node)) {
        if (key === 'parent' || key === 'metadata') continue;
        if (!node.computed && ((node.type === 'MemberExpression' && key === 'property') || (node.type === 'Property' && key === 'key'))) continue;
        identifiers(value, into);
    }
    return into;
}

function describe(n: Node): string {
    switch (n.type) {
        case 'EachBlock':
            return '{#each}';
        case 'AwaitBlock':
            return '{#await}';
        case 'SnippetBlock':
            return '{#snippet}';
        case 'RenderTag':
            return '{@render}';
        case 'HtmlTag':
            return '{@html}';
        case 'ConstTag':
            return '{@const}';
        case 'SpreadAttribute':
            return 'spread attribute';
        default:
            if (n.type.endsWith('Directive')) return `${n.type.replace('Directive', '').toLowerCase()}:${n.name as string} directive`;
            return n.name ? `<${n.name as string}>` : n.type;
    }
}
