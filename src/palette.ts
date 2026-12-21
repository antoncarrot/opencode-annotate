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

export function terminalOutput(write: (data: string | Uint8Array) => void) {
  let state: "text" | "escape" | "csi" | "osc" | "string" = "text"
  let continuation = 0
  let current = ""
  let requested = ""

  function applyPalette() {
    if (state !== "text" || continuation || current === requested) return
    current = requested
    write(current)
  }

  // Resize or theme changes can arrive while the terminal is parsing a token.
  // Track its boundary without decoding or changing the bytes sent to it.
  return {
    palette(sequence: string) {
      requested = sequence
      applyPalette()
    },
    write(bytes: Uint8Array) {
      for (const byte of bytes) {
        if (byte === 0x18 || byte === 0x1a) {
          continuation = 0
          state = "text"
        } else if (byte === 0x1b) {
          continuation = 0
          state = "escape"
        } else if (state === "osc" || state === "string") {
          if (state === "osc" && byte === 7) state = "text"
        } else if (state === "escape") {
          if (byte === 0x5b) state = "csi"
          else if (byte === 0x5d) state = "osc"
          else if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) state = "string"
          else if (byte >= 0x30) state = "text"
        } else if (state === "csi") {
          if (byte >= 0x40 && byte <= 0x7e) state = "text"
        } else if (continuation && byte >= 0x80 && byte <= 0xbf) {
          continuation--
        } else {
          continuation = byte >= 0xf0 && byte <= 0xf4 ? 3
            : byte >= 0xe0 && byte <= 0xef ? 2
            : byte >= 0xc2 && byte <= 0xdf ? 1 : 0
        }
      }
      write(bytes)
      applyPalette()
    },
  }
}
