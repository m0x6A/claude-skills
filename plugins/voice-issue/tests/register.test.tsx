import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'voice-issue',
  component: 'Pane',
  requestId: 'voice-issue',
  surface: 'terminal',
  props: {
    title: 'Voice → issue',
    isFocused: true,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'voice-issue',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isWorking: false, rows: 10, columns: 100 },
} as const

const DRAFT = {
  title: 'Make the band button bigger',
  body: '## Summary\nBigger button.',
  labels: ['enhancement', 'not-a-repo-label'],
}

const QUESTIONS_START = 'You ask the follow-up questions'

// Each act waits for the work it started to settle while the recorder and the transcriber
// sleep on the mock clock, about half a second each.
const SLOW = { timeoutMs: 30_000 }

type Reply = { text: string } | { refuse: string }

type World = {
  argv: string[][]
  spawned: string[][]
  models: { system: string; prompt: string }[]
  submitted: string[]
  logs: string[]
  toasts: string[]
  closed: string[]
  issueBody: string | null
  // What the follow-up questions call answers (its system prompt starts with QUESTIONS_START).
  questions: Reply
  // Queued replies for the drafting calls, answered in order; then DRAFT.
  replies: Reply[]
  // What the transcriber answers for a WAV path: { text } or { error }.
  transcribe: (wav: string) => { text?: string; error?: string }
  // What $.prompt.submit settles with.
  submit: (text: string) => { text: string } | { drop: string }
  clock: ReturnType<typeof mock.clock>
}

// Stands for the engine and the outside world. The recorder runs until `pkill -INT -f <wav>`;
// it waits on the mock clock, so a press does not wait for it, and the test advances the
// clock to let it finish. The transcriber prints "ready" and stays up.
function world(on: Parameters<Parameters<typeof test>[1]>[1]): World {
  const w: World = {
    argv: [],
    spawned: [],
    models: [],
    submitted: [],
    logs: [],
    toasts: [],
    closed: [],
    issueBody: null,
    questions: { text: '{"questions": []}' },
    replies: [],
    transcribe: () => ({ text: 'the band button should be bigger' }),
    submit: text => ({ text }),
    clock: mock.clock(on),
  }
  const stopped = new Set<string>()

  on('command.register', () => ({ value: { command: 'voice-issue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({}))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', (_, e) => {
    w.closed.push(e.id)
    return { value: {} }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: {} }
  })
  on('ui.log', (_, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    const r = w.submit(e.text)
    if ('text' in r) w.submitted.push(r.text)
    return r
  })
  on('model.complete', (_, e) => {
    w.models.push({ system: e.system ?? '', prompt: e.prompt })
    const isQuestions = (e.system ?? '').startsWith(QUESTIONS_START)
    const r = isQuestions ? w.questions : (w.replies.shift() ?? { text: JSON.stringify(DRAFT) })
    return 'text' in r
      ? { value: { isAnswered: true, text: r.text, usage: { input_tokens: 1, output_tokens: 1 } } }
      : { value: { isAnswered: false, reason: r.refuse } }
  })
  on('process.spawn', async function* (_, e) {
    const argv = [...e.argv]
    w.spawned.push(argv)
    if (argv[0] === 'pw-record' || argv[0] === 'rec') {
      const wav = argv[argv.length - 1]
      while (!stopped.has(wav)) await w.clock.sleep(50)
      return { value: { code: 0, signal: null } }
    }
    yield { stream: 'stdout' as const, text: 'ready\n' }
    await w.clock.sleep(3_600_000)
    return { value: { code: 0, signal: null } }
  })
  let temp = 0
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    w.argv.push(argv)
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (argv[0] === 'uname') return ok('Linux\n')
    if (argv[0] === 'sh' && argv[2]?.includes('mktemp')) return ok(`/tmp/voice-issue.${++temp}\n`)
    if (argv[0] === 'sh') return ok('/home/u/.local/share/voice-issue/venv')
    if (argv[0] === 'test') return ok('')
    if (argv[0] === 'gh' && argv[1] === 'repo') return ok('o/r\n')
    if (argv[0] === 'gh' && argv[1] === 'label') return ok('bug\nenhancement\n')
    if (argv[0] === 'gh' && argv[1] === 'issue') {
      w.issueBody = typeof e.init?.stdin === "string" ? e.init.stdin : null
      return ok('https://github.com/o/r/issues/42\n')
    }
    if (argv[0] === 'pkill') {
      stopped.add(argv[argv.length - 1])
      return ok('')
    }
    if (argv[0] === 'rm') return ok('')
    if (argv[2] === '-c' && argv[3]?.includes('s.connect')) return ok(JSON.stringify(w.transcribe(argv[5])))
    return { value: { exitCode: 127, stdout: '', stderr: 'not found' } }
  })
  return w
}

type Ui = Awaited<ReturnType<Parameters<Parameters<typeof test>[1]>[0]['ui']['mount']>>

// Stops the note /voice-issue started: Stop, then the clock moves so the recorder exits.
async function recordNote(ui: Ui, w: World) {
  await ui.press({ key: 'stop' })
  await w.clock.advance(100)
}

async function openPane($: Parameters<Parameters<typeof test>[1]>[0]) {
  await $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'voice-issue', args: '' })
  return $.ui.mount(PANE)
}

// ── Today's flow (guards) ────────────────────────────────────────────────

test('review, revise and create still work', SLOW, async ($, on) => {
  const w = world(on)
  const ui = await openPane($)
  await recordNote(ui, w)

  expect(await ui.find({ key: 'create' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Make the band button bigger' })).toBeTruthy()

  w.replies.push({ text: JSON.stringify({ ...DRAFT, title: 'Make the band button larger' }) })
  await ui.input({ key: 'revise', text: 'say larger', kind: 'submit' })
  expect(w.models.at(-1)?.prompt).toContain('Revise it as asked: say larger')
  expect(await ui.find({ type: 'Text', text: 'Make the band button larger' })).toBeTruthy()

  await ui.press({ key: 'create' })
  const made = w.argv.find(a => a[0] === 'gh' && a[1] === 'issue')
  expect(made).toEqual([
    'gh', 'issue', 'create', '--title', 'Make the band button larger', '--body-file', '-', '--label', 'enhancement',
  ])
  expect(w.issueBody).toContain('<details><summary>Original voice note</summary>')
  expect(w.issueBody).toContain('the band button should be bigger')
  expect(await ui.find({ type: 'Text', text: /Created https:\/\/github.com\/o\/r\/issues\/42/ })).toBeTruthy()
  await ui.unmount()
})

test('unknown labels are dropped', SLOW, async ($, on) => {
  const w = world(on)
  const ui = await openPane($)
  await recordNote(ui, w)
  expect(await ui.find({ type: 'Text', text: 'Labels: enhancement' })).toBeTruthy()
  await ui.unmount()
})

test('band shows the right button per phase', SLOW, async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'band-speak' })).toBeTruthy()

  await band.press({ key: 'band-speak' })
  expect(await band.find({ key: 'band-stop' })).toBeTruthy()

  await band.press({ key: 'band-stop' })
  await w.clock.advance(100)
  expect(await band.find({ key: 'band-review' })).toBeTruthy()
  await band.unmount()
})
