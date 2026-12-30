const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen|virtualbox|vmware|disabled/i;

/**
 * Checks whether the browser exposes a hardware-accelerated WebGL context.
 * Returns false when Chrome has "Use graphics acceleration when available"
 * disabled (either context creation fails with failIfMajorPerformanceCaveat
 * or the browser falls back to a known software rasterizer like SwiftShader).
 */
export function hasHardwareWebGL(): boolean {
  if (typeof document === 'undefined') return false;

  let canvas: HTMLCanvasElement | null = null;
  let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;

  try {
    canvas = document.createElement('canvas');
    const attrs: WebGLContextAttributes = {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      failIfMajorPerformanceCaveat: true,
    };

    gl =
      (canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null) ||
      (canvas.getContext('webgl', attrs) as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl', attrs) as WebGLRenderingContext | null);

    if (!gl || gl.isContextLost()) return false;

    const vendor = String(gl.getParameter(gl.VENDOR) ?? '');
    const renderer = String(gl.getParameter(gl.RENDERER) ?? '');
    if (SOFTWARE_RENDERER_RE.test(vendor) || SOFTWARE_RENDERER_RE.test(renderer)) return false;

    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const unmaskedVendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? '');
      const unmaskedRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '');
      if (SOFTWARE_RENDERER_RE.test(unmaskedVendor) || SOFTWARE_RENDERER_RE.test(unmaskedRenderer)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  } finally {
    // Release the probe context immediately so we never consume a browser WebGL slot.
    try {
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Ignore cleanup errors on restricted contexts.
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/** How the globe backdrop is drawn. 'software' runs the same scene on the CPU renderer. */
export type GlobeMode = 'webgl' | 'software' | 'none';

/**
 * Picks the globe renderer: hardware WebGL when available, otherwise the CPU renderer.
 * `?globe=webgl` / `?globe=software` forces one, to compare the two side by side.
 */
export function pickGlobeMode(): GlobeMode {
  if (typeof window === 'undefined') return 'none';
  const forced = new URLSearchParams(window.location.search).get('globe');
  if (forced === 'webgl' || forced === 'software') return forced;
  return hasHardwareWebGL() ? 'webgl' : 'software';
}
