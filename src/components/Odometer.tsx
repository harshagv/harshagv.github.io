import React, { useRef } from 'react';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { useGSAP } from '@gsap/react';

gsap.registerPlugin(ScrollTrigger);

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

interface OdometerProps {
  value: number;
  pad?: number;
  suffix?: string;
  className?: string;
  digitClassName?: string;
}

const Odometer: React.FC<OdometerProps> = ({
  value,
  pad = 2,
  suffix = '.',
  className = 'mr-4 font-mono font-bold text-[var(--color-accent)] opacity-80 group-hover:opacity-100 transition-opacity',
  digitClassName = '',
}) => {
  const containerRef = useRef<HTMLSpanElement>(null);
  const formatted = Math.max(0, Math.floor(value)).toString().padStart(pad, '0');
  const digits = formatted.split('').map(Number);

  useGSAP(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const columns = gsap.utils.toArray<HTMLElement>('.digit-column', containerRef.current);

    columns.forEach((column, index) => {
      const targetDigit = digits[index];
      const stack = column.querySelector('.digit-stack') as HTMLElement | null;
      if (!stack) return;

      if (reduced) {
        gsap.set(stack, { y: `-${targetDigit * 10}%` });
        return;
      }

      gsap.fromTo(
        stack,
        { y: '0%' },
        {
          y: `-${targetDigit * 10}%`,
          duration: 1.5 + index * 0.3, // Stagger rolling between digits
          ease: 'power4.out',
          scrollTrigger: {
            trigger: containerRef.current,
            start: 'top 95%',
            toggleActions: 'play none none reverse',
          },
        }
      );
    });
  }, { scope: containerRef, dependencies: [formatted] });

  return (
    <span
      ref={containerRef}
      className={`inline-flex overflow-hidden h-[1.2em] relative leading-[1.2em] whitespace-nowrap align-bottom ${className}`}
      style={{ fontVariantNumeric: 'tabular-nums' }}
    >
      <span className="sr-only">{formatted}{suffix}</span>
      {digits.map((_, colIdx) => (
        <span key={colIdx} aria-hidden="true" className="digit-column relative h-full">
          <span className="digit-stack flex flex-col absolute top-0 left-0">
            {DIGITS.map((num) => (
              <span
                key={`${colIdx}-${num}`}
                className={`digit h-[1.2em] flex items-center justify-center ${digitClassName}`}
              >
                {num}
              </span>
            ))}
          </span>
          {/* Invisible spacer bounding box to lock CSS width */}
          <span className="opacity-0" aria-hidden="true">0</span>
        </span>
      ))}
      {suffix && <span aria-hidden="true" className="ml-[1px]">{suffix}</span>}
    </span>
  );
};

export default Odometer;
