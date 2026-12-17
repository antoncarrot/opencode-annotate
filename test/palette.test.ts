import { expect, test } from "bun:test"
import { palette } from "../src/palette.ts"

const color = (hex: string) => ({
  toInts: () => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16), 255],
})
const theme = {
  hue: { neutral: { 100: color("#f8f8f2"), 200: color("#f8f8f2"), 800: color("#282a36"), 900: color("#ffffff") } },
  decrease: (value: ReturnType<typeof color>) => value,
  text: {
    base: color("#f8f8f2"),
    muted: color("#6272a4"),
    feedback: {
      error: { base: color("#ff5555") },
      success: { base: color("#50fa7b") },
      warning: { base: color("#f1fa8c") },
      info: { base: color("#8be9fd") },
    },
  },
  background: { base: color("#282a36"), raised: { base: color("#21222c") } },
  syntax: { function: color("#50fa7b"), keyword: color("#ff79c6") },
}

test("maps ANSI colors to the OpenCode theme", () => {
  const sequence = palette(theme, "dark", false)
  expect(sequence).toContain("\x1b]4;1;#ff5555\x1b\\")
  expect(sequence).toContain("\x1b]10;#f8f8f2\x1b\\")
  expect(sequence).toContain("\x1b]11;#21222c\x1b\\")
  expect(palette(theme, "dark", true)).toContain("\x1b]11;#282a36\x1b\\")
})
