/** Meridian mark: a globe with a highlighted meridian line. */
export function Logo({ size = 24 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="mg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3b82f6" />
          <stop offset="1" stopColor="#14b8a6" />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="28" fill="url(#mg)" />
      <ellipse cx="32" cy="32" rx="12" ry="28" fill="none" stroke="#fff" strokeOpacity=".45" strokeWidth="2" />
      <path d="M4 32h56M8 18h48M8 46h48" stroke="#fff" strokeOpacity=".3" strokeWidth="2" />
      <path d="M32 4v56" stroke="#fff" strokeWidth="4" strokeLinecap="round" />
    </svg>
  )
}
