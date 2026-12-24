import { useId } from "react";
import { BRAND } from "@/lib/brand";
import { cn } from "@/lib/ui/cn";

// The Crush Coffee's logo, redrawn as vectors so it stays sharp at every size.
const SHIELD = "M2 2H152V99A75 75 0 0 1 2 99Z";

// The two beans that make a heart. `gap` is the colour behind them: it draws the creases and the space between.
function Beans({ gap }: { gap: string }) {
  return (
    <g fill="currentColor" stroke={gap} strokeWidth="1.8" strokeLinecap="round">
      <ellipse cx="72.5" cy="123.5" rx="16.5" ry="12.5" transform="rotate(52 72.5 123.5)" />
      <path d="M62 112.5C64 117 68 120 73 122.5" fill="none" />
      <ellipse cx="87" cy="126.5" rx="19.5" ry="13.5" transform="rotate(-46 87 126.5)" />
      <path d="M101.5 113.5C91 117 90.5 122 88 128C85.5 134 81 138 73.5 139" fill="none" strokeWidth="2.2" />
    </g>
  );
}

// Small sizes: the shield with the beans only (the lettering would be unreadable). Decorative: the name stands next to it.
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 154 176" aria-hidden className={cn("shrink-0 text-white", className)}>
      <path d={SHIELD} fill="var(--brand-green)" stroke="var(--brand-edge)" strokeWidth="8" strokeLinejoin="round" />
      <g transform="translate(77 82) scale(2.050) translate(-82 -125.5)">
        <Beans gap="var(--brand-green)" />
      </g>
    </svg>
  );
}

// The logo's beans as a repeating print, like the cafe's wrapping paper. Fills its parent; the colour comes from the text
// colour, the gaps from the logo's green. Decorative.
export function BeanPrint({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg aria-hidden className={cn("pointer-events-none absolute inset-0 size-full", className)}>
      <pattern id={id} width="112" height="112" patternUnits="userSpaceOnUse">
        <g transform="translate(28 28) rotate(-14) scale(0.72) translate(-82 -125.5)">
          <Beans gap="var(--brand-green)" />
        </g>
        <g transform="translate(84 84) rotate(16) scale(0.72) translate(-82 -125.5)">
          <Beans gap="var(--brand-green)" />
        </g>
      </pattern>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

// The whole badge with its lettering, for the sign-in page and other places with room.
// The edge (--brand-edge) is the logo's own green on light backgrounds and lights up on dark ones, like the shop sign.
export function LogoBadge({ className }: { className?: string }) {
  const arc = useId();
  const star = "M0-5 1.3-1.7 4.8-1.6 2 .7 3 4 0 2 -3 4 -2 .7 -4.8-1.6 -1.3-1.700Z";
  return (
    <svg viewBox="-6 -6 166 188" role="img" aria-label={`${BRAND.name}. ${BRAND.tagline}.`} className={cn("shrink-0 text-white", className)}>
      <path d={SHIELD} fill="none" stroke="var(--brand-edge)" strokeWidth="9" strokeLinejoin="round" />
      <path d={SHIELD} fill="var(--brand-green)" />
      <g fill="currentColor" textAnchor="middle" fontWeight="900" className="font-display">
        <text x="77" y="42" fontSize="19">THE</text>
        <text x="77" y="68.5" fontSize="26" textLength="91" lengthAdjust="spacingAndGlyphs">CRUSH</text>
        <text x="77" y="92.5" fontSize="23" textLength="91" lengthAdjust="spacingAndGlyphs">COFFEE</text>
      </g>
      <Beans gap="var(--brand-green)" />
      <path d={star} transform="translate(17.5 110)" fill="currentColor" />
      <path d={star} transform="translate(136.5 110)" fill="currentColor" />
      <path id={arc} d="M14.5 121A65.5 65.5 0 0 0 139.5 121" fill="none" />
      <text fill="currentColor" textAnchor="middle" fontSize="8.6" fontWeight="600" letterSpacing="0.9" className="font-display">
        <textPath href={`#${arc}`} startOffset="50%">GOOD COFFEE EVERY DAY</textPath>
      </text>
    </svg>
  );
}
