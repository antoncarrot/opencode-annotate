import { mkdtempSync, rmSync } from "node:fs"
import { feedback, fileReview, type Review } from "./sources.ts"

// Only the socket lives on disk. Both the input snapshot and the feedback stay
// in memory. Never interpolate paths, message text or annotations into a shell.
const curl = `curl -qsS --noproxy '*' --unix-socket "$ANNOTATE_SOCKET" --max-time 20`
const feedbackLimit = 4 * 1024 * 1024
const tooLarge = "Feedback exceeds 4 MiB. Select less text or remove notes, then retry."

// The trailing sentinel prevents command substitution from stripping newlines.
const transfer = `
document=$(${curl} --fail http://localhost/ && printf '.') || exit 71
document=\${document%.}
bytes=$(LC_ALL=C; printf '%s' "\${#document}")
[ "$bytes" = "$ANNOTATE_BYTES" ] || exit 72
# Cancellation removes the socket, including when curl was about to finish.
[ -S "$ANNOTATE_SOCKET" ] || exit 0
printf '%s' "$document" | "$0" last --stdin
`

export function launch(
  cwd: string,
  review: Review,
  cols: number,
  rows: number,
  output: (bytes: Uint8Array) => void,
  preview: (markdown: string) => void,
  finish: (error?: string) => void,
  report: (error: string) => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const bin = Bun.which("plannotator-tui", { PATH: process.env.PATH })
  if (!bin) throw new Error("Install plannotator-tui and add it to PATH.")
  if (!Bun.which("curl", { PATH: process.env.PATH })) throw new Error("Install curl to transfer review feedback.")
  const document = "text" in review ? review.text : undefined
  if (document !== undefined && (!document.isWellFormed() || document.includes("\0"))) {
    throw new Error("The review contains text that cannot be transferred to Plannotator.")
  }
  const dir = mkdtempSync("/tmp/opencode-annotate-")
  const socket = `${dir}/review.sock`
  const env = { ...process.env }
  // A launcher-provided agent target would take precedence over our preview.
  for (const key of Object.keys(env)) {
    if (/^(HERDR_|REX_|HC_|PI_|PLANNOTATOR_.*(?:TARGET|PANE|DELIVER|REX|PI_|HC_|HERDR))/.test(key)) delete env[key]
  }
  let sent = false
  let closed = false
  let width = cols
  let height = rows
  let timer: ReturnType<typeof setTimeout> | undefined
  let server: Bun.Server<undefined> | undefined
  let proc: Bun.Subprocess | undefined

  function dispose() {
    if (closed) return
    closed = true
    signal?.removeEventListener("abort", dispose)
    clearTimeout(timer)
    server?.stop(true)
    rmSync(dir, { recursive: true, force: true })
    if (!proc) return
    const child = proc
    if (child.exitCode !== null) {
      child.terminal?.close()
      return
    }
    child.terminal?.write("q")
    function signalGroup(signal: NodeJS.Signals | 0) {
      try {
        return process.kill(-child.pid, signal)
      } catch (cause) {
        const { code } = cause as NodeJS.ErrnoException
        if (code !== "ESRCH" && code !== "EPERM") throw cause
        return false
      }
    }
    // SIGTERM lets Plannotator clean up Git even before it starts reading keys.
    const terminate = setTimeout(() => signalGroup("SIGTERM"), 150)
    const kill = setTimeout(() => {
      signalGroup("SIGKILL")
      child.terminal?.close()
    }, 1200)
    void child.exited.then(() => {
      child.terminal?.close()
      if (!signalGroup(0)) {
        clearTimeout(terminate)
        clearTimeout(kill)
      }
    })
  }

  function end(message?: string) {
    if (closed) return
    dispose()
    finish(message)
  }

  function oversized() {
    if (!closed && !sent) report(tooLarge)
    return new Response(tooLarge, { status: 413 })
  }

  try {
    signal?.addEventListener("abort", dispose, { once: true })
    server = Bun.serve({
      unix: socket,
      // Read at most the feedback limit so we can return an actionable 413.
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      async fetch(request) {
        if (request.method === "GET" && document !== undefined) return new Response(document)
        if (request.method !== "POST") return new Response(null, { status: 405 })
        if (sent || closed) return new Response(null, { status: 409 })
        if (Number(request.headers.get("content-length")) > feedbackLimit) return oversized()
        const reader = request.body?.getReader()
        if (!reader) return new Response(null, { status: 409 })
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        let size = 0
        let text = ""
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > feedbackLimit) {
              void reader.cancel().catch(() => {})
              return oversized()
            }
            text += decoder.decode(value, { stream: true })
          }
          text += decoder.decode()
        } catch {
          return new Response("Send complete UTF-8 feedback and retry.", { status: 400 })
        }
        if (sent || closed || !text.trim()) return new Response(null, { status: 409 })
        sent = true
        preview(feedback(review, text))
        // Let the delivery command receive the response before closing the panel.
        timer = setTimeout(end, 150)
        return new Response("Review feedback is ready in OpenCode.")
      },
    })
    async function start(bin: string) {
      let args: string[]
      if (review.kind === "markdown") {
        const checked = await fileReview(cwd, review.title)
        if (checked.kind !== "markdown" || checked.path !== review.path) {
          throw new Error("The selected Markdown path changed. Open it again to retry.")
        }
        args = [bin, checked.path]
      } else if (review.kind === "git") {
        args = [bin, "review"]
      } else {
        args = ["/bin/sh", "-c", transfer, bin]
      }
      if (closed) return
      proc = Bun.spawn(args, {
        cwd,
        env: {
          ...env,
          TERM: "xterm-256color",
          ANNOTATE_SOCKET: socket,
          ANNOTATE_BYTES: document === undefined ? undefined : String(Buffer.byteLength(document)),
          PLANNOTATOR_FEEDBACK_HISTORY: "0",
          PLANNOTATOR_TUI_DELIVER_CMD: `${curl} --fail --data-binary @- http://localhost/`,
        },
        terminal: { cols: width, rows: height, data: (_, bytes) => { if (!closed) output(bytes) } },
      })
      const code = await proc.exited
      if (document !== undefined && code === 71) return end("Could not transfer the review to Plannotator. Retry the review.")
      if (document !== undefined && code === 72) return end("The review transfer returned the wrong byte count. Retry the review.")
      end(code && !sent ? `Plannotator exited with status ${code}.` : undefined)
    }
    void start(bin).catch(cause => end(String(cause)))
    return {
      write: (data: Uint8Array) => { if (!closed && !sent) proc?.terminal?.write(data) },
      resize: (cols: number, rows: number) => {
        width = cols
        height = rows
        if (!closed) proc?.terminal?.resize(cols, rows)
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
