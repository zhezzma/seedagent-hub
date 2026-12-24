import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isBuiltin } from "node:module";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { parse } from "vue/compiler-sfc";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceDir = join(root, "src");
const extensionDir = join(sourceDir, "extensions");
const sharedDir = join(sourceDir, "shared");
const codeSuffixes = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"];

type ImportEdge = { spec: string; runtime: boolean; line: number };
type GraphEdge = { target: string; runtime: boolean; line: number };

function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
    });
}

function under(base: string, file: string): boolean {
    const rel = relative(base, file);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function owner(path: string): string | undefined {
    if (under(sharedDir, path)) return "shared";
    if (under(extensionDir, path)) return relative(extensionDir, path).split(sep)[0];
    return undefined;
}

function uiPath(path: string): boolean {
    const parts = relative(sourceDir, path).split(sep);
    return parts[0] === "shared" ? parts[1] === "ui" : parts[2] === "ui-src";
}

function importEdges(source: string, filename: string): ImportEdge[] {
    // SFC parser handles both ordinary <script> and <script setup>, without
    // accidentally analyzing template text or comments as imports.
    const result: ImportEdge[] = [];
    const blocks = filename.endsWith(".vue")
        ? (() => {
            const { descriptor, errors } = parse(source, { filename });
            expect(errors, filename).toEqual([]);
            return [descriptor.script, descriptor.scriptSetup].filter(block => block !== null)
                .map(block => {
                    if (block.src) result.push({ spec: block.src, runtime: true, line: block.loc.start.line });
                    return { text: block.content, lineOffset: block.loc.start.line - 1, lang: block.lang };
                });
        })()
        : [{ text: source, lineOffset: 0, lang: extname(filename).slice(1) }];
    for (const block of blocks) {
        const scriptKind = block.lang === "tsx" ? ts.ScriptKind.TSX : block.lang === "jsx" ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
        const ast = ts.createSourceFile(filename, block.text, ts.ScriptTarget.Latest, true, scriptKind);
        const add = (node: ts.Node | undefined, runtime: boolean) => {
            if (!node || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return;
            result.push({ spec: node.text, runtime, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 + block.lineOffset });
        };
        function visit(node: ts.Node) {
            if (ts.isImportDeclaration(node)) {
                const clause = node.importClause;
                const named = clause?.namedBindings;
                const typeOnly = clause && (clause.isTypeOnly ||
                    (!clause.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every(e => e.isTypeOnly)));
                add(node.moduleSpecifier, !typeOnly);
            } else if (ts.isExportDeclaration(node)) {
                const clause = node.exportClause;
                const typeOnly = node.isTypeOnly || (clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every(e => e.isTypeOnly));
                add(node.moduleSpecifier, !typeOnly);
            } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
                add(node.moduleReference.expression, !node.isTypeOnly);
            } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                ts.isIdentifier(node.expression) && node.expression.text === "require")) {
                add(node.arguments[0], true);
            } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
                add(node.argument.literal, false);
            }
            ts.forEachChild(node, visit);
        }
        visit(ast);
    }
    return result;
}

// No repository-root/internal aliases are exposed by the Hub's public SDK.
function forbiddenSourceSpecifier(spec: string): boolean {
    return spec === "@" || spec.startsWith("@/") || /^(?:[A-Za-z]:|[\\/]|file:)/i.test(spec);
}

const publicSdkPaths = new Set(["@seedagent/sdk", "@seedagent/sdk/ui", "@seedagent/sdk/shared-packages.json"]);

function resolveLocal(from: string, spec: string, known: Set<string>): string | undefined {
    const path = resolve(dirname(from), spec);
    // Extension sources use NodeNext .js specifiers and actual TS source files.
    // Explicit existing resources (JSON/CSS etc.) still need ownership checks.
    const withoutJs = path.replace(/\.(?:c|m)?jsx?$/, "");
    const candidates = [path, ...codeSuffixes.map(suffix => withoutJs + suffix),
        ...codeSuffixes.map(suffix => join(path, "index" + suffix))];
    return candidates.find(candidate => known.has(candidate)) ??
        candidates.find(candidate => !codeSuffixes.includes(extname(candidate)) && existsSync(candidate) && statSync(candidate).isFile());
}

function cycle(graph: Map<string, GraphEdge[]>, runtimeOnly: boolean): string[] | undefined {
    const visited = new Set<string>();
    const stack = new Set<string>();
    const trace: string[] = [];
    function visit(file: string): string[] | undefined {
        if (stack.has(file)) return [...trace.slice(trace.indexOf(file)), file];
        if (visited.has(file)) return;
        visited.add(file);
        stack.add(file);
        trace.push(file);
        for (const edge of graph.get(file) ?? []) {
            if (runtimeOnly && !edge.runtime) continue;
            const found = visit(edge.target);
            if (found) return found;
        }
        stack.delete(file);
        trace.pop();
    }
    for (const file of graph.keys()) {
        const found = visit(file);
        if (found) return found;
    }
}

describe("official extension architecture", () => {
    it("extracts actual static, re-export, literal dynamic and type dependencies from Vue scripts", () => {
        const edges = importEdges("<script lang='ts'>\nexport type { A } from './a.js'\nexport { B } from './b.js'\n</script><script setup lang='ts'>\nimport { type T } from './types.js'\nimport { type T2, value } from './mixed.js'\nconst v = await import(`./lazy.js`)\nconst x = require('./require.cjs')\ntype Y = import('./y.js').Y\nexport type { Private } from '@/extensions/other/private.js'\nimport type { Other } from '@'\n// import('./comment.js')\n</script>", "Fixture.vue");
        expect(edges.map(({ spec, runtime }) => [spec, runtime])).toEqual([
            ["./a.js", false], ["./b.js", true], ["./types.js", false], ["./mixed.js", true],
            ["./lazy.js", true], ["./require.cjs", true], ["./y.js", false],
            ["@/extensions/other/private.js", false], ["@", false],
        ]);
        expect(edges.filter(edge => forbiddenSourceSpecifier(edge.spec)).map(edge => edge.spec))
            .toEqual(["@/extensions/other/private.js", "@"]);
        expect(importEdges("<script lang='ts' src='../other-extension/private.ts'></script>", "External.vue")
            .map(({ spec, runtime }) => [spec, runtime])).toEqual([["../other-extension/private.ts", true]]);
        // The SDK directory exists, but the actual module edge is its index,
        // not the directory itself. Code resolution must precede asset checks.
        const sdkIndex = join(root, "packages", "sdk", "ui", "index.ts");
        expect(resolveLocal(join(root, "packages", "sdk", "fixture.ts"), "./ui", new Set([sdkIndex])))
            .toBe(sdkIndex);
        expect(publicSdkPaths.has("@seedagent/sdk/shared-packages.json")).toBe(true);
        expect(publicSdkPaths.has("@seedagent/sdk/src/private.js")).toBe(false);
    });

    it("keeps source ownership, SDK boundaries and browser runtime dependencies acyclic", () => {
        const files = walk(sourceDir).filter(file => codeSuffixes.includes(extname(file)));
        const known = new Set(files);
        const graph = new Map<string, GraphEdge[]>();
        const errors: string[] = [];
        const nodeDependencies = new Map<string, string[]>();
        const extensions = readdirSync(extensionDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
        const extensionPackages = new Set(extensions.map(entry =>
            JSON.parse(readFileSync(join(extensionDir, entry.name, "package.json"), "utf8")).name as string));
        for (const file of files) {
            const edges: GraphEdge[] = [];
            graph.set(file, edges);
            for (const dep of importEdges(readFileSync(file, "utf8"), file)) {
                const where = relative(root, file) + ":" + dep.line;
                if (dep.spec.startsWith("@seedagent/sdk/") && !publicSdkPaths.has(dep.spec)) {
                    errors.push(where + " imports non-public SDK path: " + dep.spec);
                }
                const packageName = dep.spec.startsWith("@") ? dep.spec.split("/").slice(0, 2).join("/") : dep.spec.split("/")[0];
                if (extensionPackages.has(packageName)) errors.push(where + " imports private extension package: " + dep.spec);
                if (dep.runtime && (isBuiltin(dep.spec) || dep.spec === "@seedagent/sdk")) {
                    nodeDependencies.set(file, [...(nodeDependencies.get(file) ?? []), dep.spec]);
                }
                if (forbiddenSourceSpecifier(dep.spec)) {
                    errors.push(where + " uses an absolute/internal alias import: " + dep.spec);
                    continue;
                }
                if (!dep.spec.startsWith(".")) continue;
                const target = resolveLocal(file, dep.spec, known);
                if (!target) {
                    errors.push(where + " unresolved local source import: " + dep.spec);
                    continue;
                }
                const canonical = realpathSync(target);
                const fromOwner = owner(file);
                const targetOwner = owner(canonical);
                if (!targetOwner || targetOwner !== fromOwner && targetOwner !== "shared") {
                    errors.push(where + " crosses ownership boundary: " + relative(root, canonical));
                }
                if (dep.runtime && !uiPath(file) && uiPath(canonical)) {
                    errors.push(where + " backend/shared runtime imports UI: " + dep.spec);
                }
                if (known.has(target)) edges.push({ target, runtime: dep.runtime, line: dep.line });
            }
        }
        expect(errors).toEqual([]);
        expect(cycle(graph, true)?.map(file => relative(root, file))).toBeUndefined();
        // Even erased imports cannot turn a dependency into a reverse layer edge.
        expect(cycle(graph, false)?.map(file => relative(root, file))).toBeUndefined();

        const browserFiles = new Set<string>();
        function visitBrowser(file: string) {
            if (browserFiles.has(file)) return;
            browserFiles.add(file);
            for (const edge of graph.get(file) ?? []) if (edge.runtime) visitBrowser(edge.target);
        }
        for (const file of files.filter(uiPath)) visitBrowser(file);
        expect([...browserFiles].flatMap(file => (nodeDependencies.get(file) ?? [])
            .map(spec => relative(root, file) + " imports server-only runtime module " + spec))).toEqual([]);
    });

    it("declares build entrypoints and content resources within each extension's own root/vendor namespace", () => {
        const errors: string[] = [];
        for (const entry of readdirSync(extensionDir, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
            const dir = join(extensionDir, entry.name);
            const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
            const manifest = pkg.pi;
            const local = (value: string, field: string, vendorAllowed = false) => {
                const segments = value.replaceAll("\\", "/").split("/");
                if (segments.includes("..") || !value.startsWith("./")) {
                    if (vendorAllowed && !segments.includes("..") &&
                        (value === "<vendor>/" + manifest.id || value.startsWith("<vendor>/" + manifest.id + "/"))) return;
                    errors.push(entry.name + " invalid " + field + ": " + value);
                    return;
                }
                const target = resolve(dir, value);
                if (!existsSync(target) || !under(dir, realpathSync(target))) errors.push(entry.name + " missing/out-of-root " + field + ": " + value);
            };
            for (const field of ["extensions", "skills", "prompts", "tools"]) {
                for (const value of manifest[field] ?? []) local(value, field, field !== "extensions");
            }
            for (const view of manifest.views ?? []) {
                if (view.src) local(view.src, "view.src");
            }
            for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
                for (const [name, version] of Object.entries(pkg[field] ?? {})) {
                    if (typeof version === "string" && /^(?:file:|link:|workspace:)/.test(version))
                        errors.push(entry.name + " has a non-independent " + field + " package: " + name);
                }
            }
        }
        expect(errors).toEqual([]);
    });
});
