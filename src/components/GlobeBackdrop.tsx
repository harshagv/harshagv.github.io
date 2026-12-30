import React, { Suspense, useEffect, useRef } from 'react';
import { Canvas } from '@react-three/fiber';
import type { GLProps } from '@react-three/fiber';
import { Loader } from '@react-three/drei';
import { setConsoleFunction } from 'three';
import Scene from './Scene';
import { SoftwareRenderer } from '../three/SoftwareRenderer';
import type { GlobeMode } from '../utils/gpu';

// R3F (up to 9.8.x) still creates a THREE.Clock, which three r183 deprecates in favour of
// THREE.Timer. Drop that one upstream notice; every other three.js message passes through.
const CLOCK_DEPRECATION = 'Clock: This module has been deprecated';
setConsoleFunction((type: 'log' | 'warn' | 'error', message: string, ...params: unknown[]) => {
  if (type === 'warn' && message.includes(CLOCK_DEPRECATION)) return; // arrives as 'THREE.THREE.Clock…'
  console[type](message, ...params);
});

interface GlobeBackdropProps {
  /** 'webgl' = hardware WebGLRenderer; 'software' = CPU SoftwareRenderer, same scene. */
  mode: Exclude<GlobeMode, 'none'>;
  /** Called if the WebGL context is lost (GPU reset, driver crash, acceleration turned off). */
  onContextLost: () => void;
}

const softwareGL: GLProps = ((defaults: { canvas: HTMLCanvasElement }) =>
  new SoftwareRenderer(defaults.canvas)) as unknown as GLProps;

const webGL: GLProps = {
  antialias: true,
  // Refuse a software WebGL (SwiftShader etc.): the CPU renderer is faster and identical.
  failIfMajorPerformanceCaveat: true,
};

const GlobeBackdrop: React.FC<GlobeBackdropProps> = ({ mode, onContextLost }) => {
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  return (
    <>
      <Canvas
        dpr={[1, 2]}
        camera={{ position: [0, 0, 8], fov: 45 }}
        gl={mode === 'software' ? softwareGL : webGL}
        eventSource={document.body}
        eventPrefix="client"
        role="img"
        aria-label="Interactive 3D Earth Globe"
        data-renderer={mode}
        onCreated={({ gl }) => {
          if (mode !== 'webgl') return;
          const canvas = gl.domElement;
          const handleLost = (e: Event) => {
            e.preventDefault();
            onContextLost();
          };
          canvas.addEventListener('webglcontextlost', handleLost, false);
          cleanupRef.current = () => canvas.removeEventListener('webglcontextlost', handleLost, false);
        }}
      >
        <Suspense fallback={null}>
          <Scene />
        </Suspense>
      </Canvas>
      <Loader
        dataInterpolation={(p) => `Loading Globe ${p.toFixed(0)}%`}
        initialState={(active) => active}
      />
    </>
  );
};

export default GlobeBackdrop;
