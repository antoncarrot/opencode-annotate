import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as files from "node:fs/promises"
import { dirname, join } from "node:path"
import { launch } from "../src/reviewer.ts"
import { fileReview, type Review } from "../src/sources.ts"

const curl = Bun.which("curl")!
const reply: Review = { kind: "reply", title: "Fixture", text: " \tCafé 🍋 $HOME `literal`\n\n" }
const feedbackLimit = 4 * 1024 * 1024
let root: string
let cwd: string
let path: string | undefined
let fixture: string | undefined
let mode: string | undefined
let panel: ReturnType<typeof launch> | undefined

beforeEach(() => {
  root = mkdtempSync("/tmp/opencode-annotate-reviewer-")
  cwd = join(root, "project")
  mkdirSync(cwd)
  path = process.env.PATH
  fixture = process.env.ANNOTATE_FIXTURE
  mode = process.env.ANNOTATE_FIXTURE_MODE
  process.env.PATH = `${root}:${path}`
  process.env.ANNOTATE_FIXTURE = root
  delete process.env.ANNOTATE_FIXTURE_MODE
  writeFileSync(join(root, "plannotator-tui"), `#!/bin/sh
printf '%s' "$ANNOTATE_SOCKET" > "$ANNOTATE_FIXTURE/socket"
printf '%s' "$$" > "$ANNOTATE_FIXTURE/plannotator.pid"
[ "$ANNOTATE_FIXTURE_MODE" != startup ] || exit 12
if [ "$ANNOTATE_FIXTURE_MODE" = git ]; then
  touch "$ANNOTATE_FIXTURE/git.index"
  trap 'rm "$ANNOTATE_FIXTURE/git.index"; exit 0' TERM
  sleep 60 & wait
fi
if [ "$1" = last ]; then /bin/cat > "$ANNOTATE_FIXTURE/document"; fi
touch "$ANNOTATE_FIXTURE/ready"
IFS= read -r unused < /dev/tty
`, { mode: 0o700 })
  writeFileSync(join(root, "curl"), `#!/bin/sh
printf '%s' "$ANNOTATE_SOCKET" > "$ANNOTATE_FIXTURE/socket"
case "$ANNOTATE_FIXTURE_MODE" in
  prefix) printf 'Valid UTF-8 prefix'; exit 28;;
  empty) exit 28;;
  mismatch) printf 'Short but successful'; exit 0;;
  slow) printf '%s' "$$" > "$ANNOTATE_FIXTURE/curl.pid"; exec /bin/sleep 60;;
  held)
    content=$(${JSON.stringify(curl)} "$@" && printf '.') || exit 28
    touch "$ANNOTATE_FIXTURE/curl.ready"
    while [ ! -e "$ANNOTATE_FIXTURE/release" ]; do /bin/sleep 0.01; done
    printf '%s' "\${content%.}"
    touch "$ANNOTATE_FIXTURE/curl.returned"
    exit 0
    ;;
esac
exec ${JSON.stringify(curl)} "$@"
`, { mode: 0o700 })
})

afterEach(() => {
  panel?.dispose()
  panel = undefined
  if (path === undefined) delete process.env.PATH
  else process.env.PATH = path
  if (fixture === undefined) delete process.env.ANNOTATE_FIXTURE
  else process.env.ANNOTATE_FIXTURE = fixture
  if (mode === undefined) delete process.env.ANNOTATE_FIXTURE_MODE
  else process.env.ANNOTATE_FIXTURE_MODE = mode
  rmSync(root, { recursive: true, force: true })
})

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check() && Date.now() < deadline) await Bun.sleep(10)
  expect(check()).toBe(true)
}

function start(review: Review = reply, signal?: AbortSignal) {
  const previews: string[] = []
  const errors: string[] = []
  const { promise, resolve } = Promise.withResolvers<string | undefined>()
  panel = launch(cwd, review, 80, 24, () => {}, text => previews.push(text), resolve, error => errors.push(error), signal)
  return { previews, errors, finished: promise }
}

const marker = (name: string) => join(root, name)
const socket = () => readFileSync(marker("socket"), "utf8")

async function request(text?: string, chunked = false) {
  const args = ["-q", "-sS", "--noproxy", "*", "--unix-socket", socket(), "--max-time", "3", "-w", "\n%{http_code}"]
  if (text !== undefined) args.push("--data-binary", "@-")
  if (chunked) args.push("-H", "Transfer-Encoding: chunked")
  const proc = Bun.spawn([curl, ...args, "http://localhost/"], { stdin: text === undefined ? undefined : Buffer.from(text), stdout: "pipe" })
  const output = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return { body: output.slice(0, -4), status: Number(output.slice(-3)) }
}

test("transfers and serves exact reply bytes, including Unicode and trailing newlines", async () => {
  start()
  await waitFor(() => existsSync(marker("ready")))
  if (!("text" in reply)) throw new Error("Expected a reply fixture")
  expect(readFileSync(marker("document"), "utf8")).toBe(reply.text)
  expect(await request()).toEqual({ body: reply.text, status: 200 })
})

test("transfers a wrapped file at the input limit", async () => {
  const source = "é".repeat(1024 * 1024 - 1) + "\n\n"
  writeFileSync(join(cwd, "fits.txt"), source)
  const review = await fileReview(cwd, "fits.txt")
  start(review)
  await waitFor(() => existsSync(marker("ready")))
  expect(readFileSync(marker("document"), "utf8")).toBe(`\`\`\`txt\n${source}\n\`\`\``)
})

for (const [fault, message] of [
  ["prefix", "Could not transfer"], ["empty", "Could not transfer"], ["mismatch", "wrong byte count"],
]) {
  test(`does not launch Plannotator after a ${fault} transfer`, async () => {
    process.env.ANNOTATE_FIXTURE_MODE = fault
    const { finished, previews } = start()
    expect(await finished).toContain(message)
    expect(existsSync(marker("plannotator.pid"))).toBe(false)
    expect(existsSync(dirname(socket()))).toBe(false)
    expect(previews).toEqual([])
  })
}

test("rejects an unsupported document before launch", () => {
  expect(() => start({ ...reply, text: "text\0more" })).toThrow("cannot be transferred")
  expect(() => start({ ...reply, text: "text\ud800more" })).toThrow("cannot be transferred")
  expect(existsSync(marker("plannotator.pid"))).toBe(false)
})

test("rejects blank and oversized feedback and accepts an exact-limit retry only once", async () => {
  const { errors, finished, previews } = start()
  await waitFor(() => existsSync(marker("ready")))
  expect((await request(" \n")).status).toBe(409)
  const text = "é".repeat(feedbackLimit / 2 - 1) + "\n\n"
  for (const chunked of [false, true]) {
    const rejected = await request(text + "x", chunked)
    expect(rejected.status).toBe(413)
    expect(rejected.body).toContain("Select less text")
  }
  expect(errors).toHaveLength(2)
  expect(previews).toEqual([])
  const accepted = await Promise.all([request(text), request(text)])
  expect(accepted.map(result => result.status).sort()).toEqual([200, 409])
  expect(previews).toEqual([text])
  expect(await finished).toBeUndefined()
  expect(existsSync(dirname(socket()))).toBe(false)
})

test("reports a startup failure and releases the socket", async () => {
  process.env.ANNOTATE_FIXTURE_MODE = "startup"
  const { finished } = start({ kind: "git", title: "Git" })
  expect(await finished).toContain("status 12")
  expect(existsSync(dirname(socket()))).toBe(false)
})

test("cancels an active transfer, removes the socket, and stops the curl process", async () => {
  process.env.ANNOTATE_FIXTURE_MODE = "slow"
  const controller = new AbortController()
  const { previews } = start(reply, controller.signal)
  await waitFor(() => existsSync(marker("curl.pid")) && readFileSync(marker("curl.pid")).length > 0)
  const pid = Number(readFileSync(marker("curl.pid"), "utf8"))
  controller.abort()
  expect(existsSync(dirname(socket()))).toBe(false)
  await waitFor(() => !Bun.spawnSync(["/bin/ps", "-p", String(pid)]).success)
  expect(existsSync(marker("plannotator.pid"))).toBe(false)
  expect(existsSync(dirname(socket()))).toBe(false)
  expect(previews).toEqual([])
})

test("does not start Plannotator if curl succeeds after a startup cancellation", async () => {
  process.env.ANNOTATE_FIXTURE_MODE = "held"
  const controller = new AbortController()
  const { previews } = start(reply, controller.signal)
  await waitFor(() => existsSync(marker("curl.ready")))
  controller.abort()
  expect(existsSync(dirname(socket()))).toBe(false)
  writeFileSync(marker("release"), "")
  await waitFor(() => existsSync(marker("curl.returned")))
  await Bun.sleep(200)
  expect(existsSync(marker("plannotator.pid"))).toBe(false)
  expect(previews).toEqual([])
})

test("lets Git review clean up after cancellation before killing the process group", async () => {
  process.env.ANNOTATE_FIXTURE_MODE = "git"
  const { previews } = start({ kind: "git", title: "Git" })
  await waitFor(() => existsSync(marker("git.index")))
  panel?.dispose()
  await waitFor(() => !existsSync(marker("git.index")))
  expect(existsSync(dirname(socket()))).toBe(false)
  expect(previews).toEqual([])
})

test("does not start a Markdown review when its startup validation returns after cancellation", async () => {
  writeFileSync(join(cwd, "review.md"), "# Review\n")
  const review = await fileReview(cwd, "review.md")
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const open = files.open
  const delay = spyOn(files, "open").mockImplementation(async (...args) => {
    const file = await open(...args)
    const close = file.close.bind(file)
    file.close = async () => {
      await close()
      entered.resolve()
      await resume.promise
    }
    return file
  })
  try {
    const { previews } = start(review, controller.signal)
    await entered.promise
    controller.abort()
    expect(controller.signal.aborted).toBe(true)
    expect(existsSync(marker("plannotator.pid"))).toBe(false)
    resume.resolve()
    await Bun.sleep(0)
    expect(existsSync(marker("plannotator.pid"))).toBe(false)
    expect(previews).toEqual([])
  } finally {
    resume.resolve()
    delay.mockRestore()
  }
})

test("rechecks the Markdown path before launching the native review", async () => {
  const file = join(cwd, "review.md")
  const outside = join(root, "outside.md")
  writeFileSync(file, "# Review\n")
  writeFileSync(outside, "# Harmless outside fixture\n")
  const review = await fileReview(cwd, "review.md")
  unlinkSync(file)
  symlinkSync(outside, file)
  const { finished, previews } = start(review)
  expect(await finished).toContain("outside")
  expect(existsSync(marker("plannotator.pid"))).toBe(false)
  expect(previews).toEqual([])
})
