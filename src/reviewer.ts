import { mkdtempSync, rmSync } from "node:fs"
import { feedback, type Review } from "./sources.ts"

// Only the socket lives on disk. Both the input snapshot and the feedback stay
// in memory. Never interpolate paths, message text or annotations into a shell.
const curl = `curl -qfsS --noproxy '*' --unix-socket "$ANNOTATE_SOCKET" --max-time 20`

export function launch(
  cwd: string,
  review: Review,
  cols: number,
  rows: number,
  output: (bytes: Uint8Array) => void,
  preview: (markdown: string) => void,
  finish: (error?: string) => void,
) {
  const bin = Bun.which("plannotator-tui")
  if (!bin) throw new Error("Install plannotator-tui and add it to PATH.")
  if (!Bun.which("curl")) throw new Error("Install curl to transfer review feedback.")
  const dir = mkdtempSync("/tmp/opencode-annotate-")
  const socket = `${dir}/review.sock`
  const env = { ...process.env }
  // A launcher-provided agent target would take precedence over our preview.
  for (const key of Object.keys(env)) {
    if (/^(HERDR_|REX_|HC_|PI_|PLANNOTATOR_.*(?:TARGET|PANE|DELIVER|REX|PI_|HC_|HERDR))/.test(key)) delete env[key]
  }
  let sent = false
  let closed = false
  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let server: Bun.Server<undefined> | undefined
  let proc: Bun.Subprocess | undefined

  function dispose() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    server?.stop(true)
    proc?.terminal?.close()
    if (proc?.exitCode === null) proc.kill("SIGKILL")
    rmSync(dir, { recursive: true, force: true })
  }

  try {
    server = Bun.serve({
      unix: socket,
      maxRequestBodySize: 2 * 1024 * 1024,
      async fetch(request) {
        if (request.method === "GET" && "text" in review) return new Response(review.text)
        if (request.method !== "POST") return new Response(null, { status: 405 })
        const text = await request.text()
        if (sent || closed || stopping || !text.trim()) return new Response(null, { status: 409 })
        preview(feedback(review, text))
        sent = true
        stopping = true
        // E leaves Plannotator running after it records delivery. Ask it to quit,
        // then stop it if that request does not close the process.
        timer = setTimeout(() => {
          if (proc?.exitCode !== null) return finish()
          proc?.terminal?.write("q")
          timer = setTimeout(() => finish(), 1000)
        }, 150)
        return new Response("Review feedback is ready in OpenCode.")
      },
    })
    const cmd = review.kind === "git" ? [bin, "review"]
      : review.kind === "markdown" ? [bin, review.path]
      : ["/bin/sh", "-c", `${curl} http://localhost/ | "$0" last --stdin`, bin]
    proc = Bun.spawn(cmd, {
      cwd,
      env: {
        ...env,
        TERM: "xterm-256color",
        ANNOTATE_SOCKET: socket,
        PLANNOTATOR_FEEDBACK_HISTORY: "0",
        PLANNOTATOR_TUI_DELIVER_CMD: `${curl} --data-binary @- http://localhost/`,
      },
      terminal: { cols, rows, data: (_, bytes) => { if (!closed) output(bytes) } },
    })
    void proc.exited.then(code => {
      if (!closed) finish(code && !sent ? `Plannotator exited with status ${code}.` : undefined)
    })
    return {
      write: (data: Uint8Array) => { if (!closed && !sent) proc?.terminal?.write(data) },
      resize: (width: number, height: number) => proc?.terminal?.resize(width, height),
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
