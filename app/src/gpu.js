// WebKit keeps at most 16 WebGL contexts per page and silently kills the oldest beyond that, which left the
// oldest sessions blank. So only a terminal that is on screen holds a context; hidden ones fall back to xterm's
// DOM renderer (paused while hidden) and get a context again when shown.
import { WebglAddon } from "@xterm/addon-webgl";

export function setGpu(p, on) {
  if (on === !!p.gpu || (on && p.gpuFailed)) return;
  if (on) {
    const addon = new WebglAddon();
    try { p.term.loadAddon(addon); } catch (e) { p.gpuFailed = true; try { addon.dispose(); } catch {} console.warn("webgl off", e); return; }
    p.gpu = addon;
    addon.onContextLoss(() => { if (p.gpu === addon) setGpu(p, false); });   // still readable; the next render retries
  } else {
    const canvases = [...p.el.querySelectorAll("canvas")], addon = p.gpu;
    p.gpu = null;
    try { addon.dispose(); } catch (e) { console.warn(e); }
    // Free the context now: waiting for garbage collection lets dead contexts count towards the 16.
    for (const c of canvases) c.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
