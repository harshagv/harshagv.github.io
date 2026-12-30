import { Component, lazy, useState, useEffect, useRef, Suspense } from 'react';
import type { ReactNode } from 'react';
import Lenis from 'lenis';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Navbar from './components/Navbar';
import Hero from './components/Hero';
import About from './components/About';
import Experience from './components/Experience';
import Certifications from './components/Certifications';
import Footer from './components/Footer';
import Cursor from './components/Cursor';
import Noise from './components/Noise';
import FloatingTerminal from './components/FloatingTerminal';
import BootSequence from './components/BootSequence';
import ScrollKinetics from './components/ScrollKinetics';
import { AnimatePresence } from 'framer-motion';
import { initGlobeDirector } from './motion/globeDirector';
import { initScrollPolish } from './motion/scrollPolish';
import SpecBand from './components/SpecBand';
import { pickGlobeMode } from './utils/gpu';
import type { GlobeMode } from './utils/gpu';

// three.js + R3F load in their own chunk, for either renderer.
const GlobeBackdrop = lazy(() => import('./components/GlobeBackdrop'));

/** Without hardware WebGL, html.no-gpu turns off CSS blurs, which are slow to composite on the CPU. */
const markGpu = (mode: GlobeMode) => document.documentElement.classList.toggle('no-gpu', mode !== 'webgl');

class GlobeErrorBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch() {
    this.props.onError();
  }

  render() {
    return this.state.hasError ? null : this.props.children;
  }
}

gsap.registerPlugin(ScrollTrigger);
// iOS Safari resizes the viewport as its toolbar collapses; refreshing every ScrollTrigger on that
// makes pinned sections jump mid-scroll. Only real width changes / rotations trigger a refresh.
ScrollTrigger.config({ ignoreMobileResize: true });

function App() {
  const [booted, setBooted] = useState(false);
  // Decided before the first render so children (BootSequence, Hero…) already see html.no-gpu.
  const [globeMode, setGlobeMode] = useState<GlobeMode>(() => {
    const mode = pickGlobeMode();
    markGpu(mode);
    return mode;
  });
  const lenisRef = useRef<Lenis | null>(null);

  useEffect(() => { markGpu(globeMode); }, [globeMode]);

  // WebGL failed (context creation threw, or the context was lost): same scene on the CPU.
  // If the CPU renderer fails too (no 2D canvas), show no globe rather than a broken one.
  const downgrade = () => setGlobeMode((m) => (m === 'webgl' ? 'software' : 'none'));

  useEffect(() => {
    const lenis = new Lenis({
      duration: 1.2,
      easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
      orientation: 'vertical',
      gestureOrientation: 'vertical',
      smoothWheel: true,
      touchMultiplier: 2,
    });

    lenisRef.current = lenis;
    (window as any).lenis = lenis; // Expose globally for Navbar routing

    // ✅ THE BRIDGE — without this, GSAP and Lenis are blind to each other
    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add((time) => lenis.raf(time * 1000));
    gsap.ticker.lagSmoothing(0);

    return () => {
      lenis.destroy();
      gsap.ticker.remove((time) => lenis.raf(time * 1000));
      lenisRef.current = null;
    };
  }, []);

  // 2. Lock / Unlock system routing based on Boot Hook
  useEffect(() => {
    if (!booted) {
      if (lenisRef.current) lenisRef.current.stop();
      window.scrollTo(0, 0);
    } else {
      if (lenisRef.current) lenisRef.current.start();
      // CRITICAL: Refresh GSAP calculations AFTER the 1000ms opacity fade is fully complete.
      // Reflowing the DOM mid-transition causes heavy GPU flicker on mobile devices.
      setTimeout(() => ScrollTrigger.refresh(), 1200);
    }
  }, [booted]);

  // 3. Globe choreography — each section drives its own leg of the globe's flight path.
  useEffect(() => {
    if (!booted) return;
    const stopGlobe = initGlobeDirector();
    const stopPolish = initScrollPolish();
    return () => { stopPolish(); stopGlobe(); };
  }, [booted]);

  return (
    <div className="relative w-full bg-transparent overflow-x-clip">
      <AnimatePresence>
        {!booted && <BootSequence onComplete={() => setBooted(true)} />}
      </AnimatePresence>

      {/* Freeze ONLY visual opacity but leave layout exact, allowing GSAP to map from ms 1 */}
      <div className={`transition-opacity duration-1000 ${booted ? 'opacity-100' : 'opacity-0'}`}>
        <Cursor />
        <Noise />

        {/* CSS LAYER (Z: -2) -> HARDWARE_SECURITY: LOGIC_TRACE at absolute bottom */}
        <div 
          className="fixed inset-0 w-full h-full z-[-2] pointer-events-none"
          style={{
            backgroundImage: `
              radial-gradient(circle at 1px 1px, rgba(0, 255, 102, 0.06) 1.5px, transparent 0),
              linear-gradient(90deg, rgba(255, 255, 255, 0.02) 1px, transparent 0),
              linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 0)
            `,
            backgroundSize: '40px 40px'
          }}
        />

        {/* BACKDROP LAYER (Z: -1) -> 3D globe + starfield: hardware WebGL, or the same scene on the CPU */}
        <div className="fixed inset-0 w-full h-full z-[-1] pointer-events-none">
          {globeMode !== 'none' && (
            <GlobeErrorBoundary key={globeMode} onError={downgrade}>
              <Suspense fallback={null}>
                <GlobeBackdrop mode={globeMode} onContextLost={downgrade} />
              </Suspense>
            </GlobeErrorBoundary>
          )}
        </div>

        {/* DOM Foreground Content */}
        <div className="relative z-10 w-full pointer-events-none">
          <Navbar />
          <main>
            <Hero />
            <About />
            <Experience />
            <SpecBand />
            <ScrollKinetics />
            <Certifications />
          </main>
          <Footer />
          <FloatingTerminal />
        </div>

      </div>
    </div>
  );
}

export default App;
