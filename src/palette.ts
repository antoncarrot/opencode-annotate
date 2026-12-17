type ColorLike = { toInts(): ArrayLike<number> }
type PaletteTheme<Color extends ColorLike> = {
  hue: { neutral: Record<number, Color> }
  decrease: (color: Color) => ColorLike
  text: {
    base: Color
    muted: Color
    feedback: { error: { base: Color }; success: { base: Color }; warning: { base: Color }; info: { base: Color } }
  }
  background: { base: Color; raised: { base: Color } }
  syntax: { function: Color; keyword: Color }
}

function hex(color: ColorLike) {
  return `#${Array.from(color.toInts()).slice(0, 3).map(value => value.toString(16).padStart(2, "0")).join("")}`
}

// Plannotator asks for ANSI colors. The embedded terminal has its own palette,
// so map those colors to the OpenCode theme before it draws.
export function palette<Color extends ColorLike>(theme: PaletteTheme<Color>, mode: "dark" | "light", fullscreen: boolean) {
  const background = fullscreen ? theme.background.base : theme.background.raised.base
  const normal = [
    theme.text.feedback.error.base,
    theme.text.feedback.success.base,
    theme.text.feedback.warning.base,
    theme.syntax.function,
    theme.syntax.keyword,
    theme.text.feedback.info.base,
    theme.text.base,
  ]
  const colors = [
    theme.hue.neutral[mode === "dark" ? 800 : 200],
    ...normal,
    theme.text.muted,
    ...normal.slice(0, -1).map(color => theme.decrease(color)),
    theme.hue.neutral[mode === "dark" ? 100 : 900],
  ]
  return colors.map((color, index) => `\x1b]4;${index};${hex(color)}\x1b\\`).join("")
    + `\x1b]10;${hex(theme.text.base)}\x1b\\\x1b]11;${hex(background)}\x1b\\`
}
