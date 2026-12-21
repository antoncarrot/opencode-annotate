import { expect, test } from "bun:test"
import { EmbeddedTerminalRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { palette, terminalOutput } from "../src/palette.ts"

const color = (hex: string) => ({
  toInts: () => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16), 255],
})

test("forwards split cursor and UTF-8 bytes intact even when the palette changes", async () => {
  const { renderer, renderOnce, dispose } = await createTestRenderer({ width: 30, height: 5 })
  try {
    const terminal = new EmbeddedTerminalRenderable(renderer, { width: 30, height: 5 })
    renderer.root.add(terminal)
    const writes: (string | Uint8Array)[] = []
    const output = terminalOutput(data => {
      writes.push(data)
      terminal.write(data)
    })
    const wide = palette(theme, "dark", false)
    const narrow = palette(theme, "dark", true)
    const cursorStart = new Uint8Array(Buffer.from("\x1b[2;"))
    const cursorEnd = new Uint8Array(Buffer.from("4H"))
    const [first, ...remaining] = Buffer.from("🍋")
    const utfStart = new Uint8Array([first])
    const utfEnd = new Uint8Array(remaining)

    output.palette(wide)
    output.write(cursorStart)
    output.palette(narrow)
    expect(writes).toEqual([wide, cursorStart])
    output.write(cursorEnd)
    output.write(utfStart)
    output.palette(wide)
    expect(writes).toEqual([wide, cursorStart, cursorEnd, narrow, utfStart])
    output.write(utfEnd)
    output.palette(wide)
    expect(writes).toEqual([wide, cursorStart, cursorEnd, narrow, utfStart, utfEnd, wide])

    const oscStart = new Uint8Array(Buffer.from("\x1b]0;Review\x1b"))
    const oscEnd = new Uint8Array(Buffer.from("\\"))
    output.write(oscStart)
    output.palette(narrow)
    expect(writes.at(-1)).toBe(oscStart)
    output.write(oscEnd)
    expect(writes.slice(-2)).toEqual([oscEnd, narrow])
    await renderOnce()
    expect(terminal.screen().lines[1]).toBe("   🍋")
  } finally {
    await dispose()
  }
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
