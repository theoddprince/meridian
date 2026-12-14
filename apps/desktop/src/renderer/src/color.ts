function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** White or near-black, whichever reads better on a solid background color (WCAG contrast). */
export function textOn(background: string): string {
  const l = luminance(background)
  const white = 1.05 / (l + 0.05)
  const dark = (l + 0.05) / (luminance('#111827') + 0.05)
  return white >= dark ? '#ffffff' : '#111827'
}
