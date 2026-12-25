<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { useHostContext } from "@seedagent/sdk/ui";
import '@xterm/xterm/css/xterm.css';

const props = defineProps<{ interactive: boolean }>();
const emit = defineEmits<{ input: [text: string]; binary: [bytes: string]; resize: [cols: number, rows: number] }>();
const ctx = useHostContext();
const el = ref<HTMLDivElement>();
let term: Terminal | undefined;
let fit: FitAddon | undefined;
let observer: ResizeObserver | undefined;
let resizeFrame = 0;
let offEnv: (() => void) | undefined;
const pendingWrites = new Set<() => void>();

function theme(dark: boolean): ITheme {
    return dark ? {
        background: "#181818", foreground: "#efefef", cursor: "#00b1ff", cursorAccent: "#181818", selectionBackground: "#1e729e80",
        black: "#181818", red: "#f87171", green: "#86efac", yellow: "#facc15", blue: "#00b1ff", magenta: "#c4b5fd", cyan: "#67e8f9", white: "#d4d4d4",
        brightBlack: "#8a8a8a", brightRed: "#fca5a5", brightGreen: "#bbf7d0", brightYellow: "#fde68a", brightBlue: "#00b1ff", brightMagenta: "#ddd6fe", brightCyan: "#a5f3fc", brightWhite: "#ffffff",
    } : {
        background: "#ffffff", foreground: "#242424", cursor: "#242424", selectionBackground: "#dfe6f0",
        black: "#242424", red: "#b91c1c", green: "#15803d", yellow: "#92400e", blue: "#1d4ed8", magenta: "#7e22ce", cyan: "#0e7490", white: "#d4d4d4",
        brightBlack: "#626262", brightRed: "#dc2626", brightGreen: "#166534", brightYellow: "#a16207", brightBlue: "#2563eb", brightMagenta: "#9333ea", brightCyan: "#0891b2", brightWhite: "#f5f5f5",
    };
}
function scheduleFit() {
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        if (!el.value?.clientWidth || !el.value.clientHeight || !fit) return;
        fit.fit();
        if (term) emit("resize", term.cols, term.rows);
    });
}
onMounted(() => {
    if (!el.value) return;
    term = new Terminal({
        fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace', fontSize: 13, lineHeight: 1.15,
        theme: theme(ctx.env.get().theme === "dark"), cursorBlink: true, scrollback: 3000,
        disableStdin: !props.interactive, convertEol: false,
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el.value);
    term.onData(data => { if (props.interactive) emit("input", data); });
    term.onBinary(data => { if (props.interactive) emit("binary", data); });
    observer = new ResizeObserver(scheduleFit);
    observer.observe(el.value);
    offEnv = ctx.env.onChange(env => { if (term) { term.options.theme = theme(env.theme === "dark"); scheduleFit(); } });
    scheduleFit();
});
watch(() => props.interactive, enabled => { if (term) term.options.disableStdin = !enabled; });
function write(bytes: Uint8Array): Promise<void> {
    return new Promise(resolve => {
        if (!term) { resolve(); return; }
        const done = () => { pendingWrites.delete(done); resolve(); };
        pendingWrites.add(done);
        term.write(bytes, done);
    });
}
function reset() { term?.reset(); }
function focus() { term?.focus(); }
function dimensions() { return term && { cols: term.cols, rows: term.rows }; }
onBeforeUnmount(() => {
    observer?.disconnect(); offEnv?.();
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    term?.dispose(); term = undefined; fit = undefined;
    for (const finish of pendingWrites) finish();
});
defineExpose({ write, reset, focus, dimensions });
</script>

<template>
    <div ref="el" class="h-full w-full min-h-0 min-w-0 overflow-hidden rounded-md" />
</template>
