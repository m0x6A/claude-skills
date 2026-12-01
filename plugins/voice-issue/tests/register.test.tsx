import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]
type Engine = Parameters<TestBody>[0]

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
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

const DRAFT = {
  title: 'Make the band button bigger',
  body: '## Summary\nBigger button.',
  labels: ['enhancement', 'not-a-repo-label'],
}

const QUESTIONS_START = 'You ask the follow-up questions'

// Each act waits for the work it started to settle while the recorder and the transcriber
// sleep on the mock clock, about half a second each.
const SLOW = { timeoutMs: 30_000 }

type Reply = { text: string } | { refuse: 'empty-reply' | 'aborted' }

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
function world(on: On): World {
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
  on('session.end', () => ({ sessionId: 's' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', (_, e) => {
    w.closed.push(e.id)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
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
      ? { value: { isAnswered: true as const, text: r.text, usage: USAGE } }
      : { value: { isAnswered: false as const, reason: r.refuse, usage: USAGE } }
  })
  on('process.spawn', async function* (_, e) {
    const argv = [...e.argv]
    w.spawned.push(argv)
    if (argv[0] === 'pw-record' || argv[0] === 'rec') {
      const wav = argv.at(-1) ?? ''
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
    const ran = (exitCode: number, stdout: string, stderr = '') => ({
      value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
    })
    const ok = (stdout: string) => ran(0, stdout)
    if (argv[0] === 'uname') return ok('Linux\n')
    if (argv[0] === 'sh' && argv[2]?.includes('mktemp')) return ok(`/tmp/voice-issue.${++temp}\n`)
    if (argv[0] === 'sh') return ok('/home/u/.local/share/voice-issue/venv')
    if (argv[0] === 'test') return ok('')
    if (argv[0] === 'gh' && argv[1] === 'repo') return ok('o/r\n')
    if (argv[0] === 'gh' && argv[1] === 'label') return ok('bug\nenhancement\n')
    if (argv[0] === 'gh' && argv[1] === 'issue') {
      w.issueBody = typeof e.init?.stdin === 'string' ? e.init.stdin : null
      return ok('https://github.com/o/r/issues/42\n')
    }
    if (argv[0] === 'pkill') {
      stopped.add(argv.at(-1) ?? '')
      return ok('')
    }
    if (argv[0] === 'rm') return ok('')
    if (argv[2] === '-c' && argv[3]?.includes('s.connect')) return ok(JSON.stringify(w.transcribe(argv[5] ?? '')))
    return ran(127, '', 'not found')
  })
  return w
}

// Starts the session, runs /voice-issue (which starts recording) and mounts its pane.
async function openPane($: Engine) {
  await $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({
    command: 'voice-issue',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  return $.ui.mount(PANE)
}

type Ui = Awaited<ReturnType<typeof openPane>>

// Stops the note /voice-issue started: Stop, then the clock moves so the recorder exits.
async function recordNote(ui: Ui, w: World) {
  await ui.press({ key: 'stop' })
  await w.clock.advance(100)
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

// ── Follow-up questions (#15) ────────────────────────────────────────────

const Q = {
  acceptance: { section: 'acceptance', text: 'How will you check the button is bigger?' },
  done: { section: 'done', text: 'What must be finished before this is done?' },
  keep: { section: 'must-not-break', text: 'What must keep working?' },
  scope: { section: 'out-of-scope', text: 'What is left out?' },
  affected: { section: 'affected', text: 'Who sees the band?' },
  unknown: { section: 'colour', text: 'Which colour?' },
}

function asks(...questions: { section: string; text: string }[]) {
  return { text: JSON.stringify({ questions }) }
}

const draftCalls = (w: World) => w.models.filter(m => !m.system.startsWith(QUESTIONS_START))

test('asks follow-up questions before drafting', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance, Q.done, Q.keep)
  const ui = await openPane($)
  await recordNote(ui, w)

  expect(await ui.find({ type: 'Text', text: Q.acceptance.text })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Question 1 of 3 · How we'll know it works/ })).toBeTruthy()
  expect(await ui.find({ key: 'create' })).toBeFalsy()
  expect(w.models).toHaveLength(1)
  expect(w.models[0]!.system.startsWith(QUESTIONS_START)).toBe(true)
  expect(w.models[0]!.prompt).toContain('the band button should be bigger')
  await ui.unmount()
})

test('questions prompt asks about the planning gaps', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.unknown, Q.acceptance, Q.done, Q.keep, Q.scope, Q.affected, Q.acceptance)
  const ui = await openPane($)
  await recordNote(ui, w)

  const system = w.models[0]!.system
  for (const words of ['acceptance criteria', 'definition of done', 'must keep working', 'out of scope', 'who is affected', 'at most 5']) {
    expect(system.toLowerCase()).toContain(words)
  }
  // The unknown section is dropped and the list is cut at five.
  expect(await ui.find({ type: 'Text', text: /Question 1 of 5 · How we'll know it works/ })).toBeTruthy()
  await ui.unmount()
})

test('no questions goes straight to the draft', SLOW, async ($, on) => {
  const w = world(on)
  const ui = await openPane($)
  await recordNote(ui, w)

  expect(w.models).toHaveLength(2)
  expect(w.models[0]!.system.startsWith(QUESTIONS_START)).toBe(true)
  expect(await ui.find({ key: 'create' })).toBeTruthy()
  await ui.unmount()
})

test('questions failure falls back to the draft', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = { refuse: 'empty-reply' }
  const ui = await openPane($)
  await recordNote(ui, w)

  expect(await ui.find({ key: 'create' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Couldn't get follow-up questions \(empty-reply\); drafted from the note/ })).toBeTruthy()
  expect(w.logs).toContain('voice-issue: follow-up questions unavailable: empty-reply')
  await ui.unmount()
})

test('reload keeps the questions and drops a live answer recording', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance, Q.done)
  const ui = await openPane($)
  await recordNote(ui, w)
  await ui.input({ key: 'answer', text: 'it is twice as tall', kind: 'submit' })
  await ui.press({ key: 'speak-answer' })
  expect(await ui.find({ key: 'stop-answer' })).toBeTruthy()

  await $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
  await w.clock.advance(100)
  expect(await ui.find({ type: 'Text', text: Q.done.text })).toBeTruthy()
  expect(await ui.find({ key: 'stop-answer' })).toBeFalsy()
  expect(w.argv.some(a => a[0] === 'pkill' && a[3]!.endsWith('/answer.wav'))).toBe(true)

  await ui.press({ key: 'draft-now' })
  expect(draftCalls(w)[0]!.prompt).toContain('it is twice as tall')
  await ui.unmount()
})

test('typed, skipped and spoken answers', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance, Q.keep, Q.done, Q.scope)
  w.transcribe = wav => ({ text: wav.endsWith('/answer.wav') ? 'tests and the README' : 'the band button should be bigger' })
  const ui = await openPane($)
  await recordNote(ui, w)

  await ui.input({ key: 'answer', text: 'it is twice as tall', kind: 'submit' })
  await ui.press({ key: 'skip' })
  expect(await ui.find({ type: 'Text', text: Q.done.text })).toBeTruthy()

  await ui.press({ key: 'speak-answer' })
  // While the answer records, Stop answer is all there is.
  expect(await ui.find({ key: 'stop-answer' })).toBeTruthy()
  expect(await ui.find({ key: 'skip' })).toBeFalsy()
  expect(await ui.find({ key: 'draft-now' })).toBeFalsy()
  expect(await ui.find({ key: 'answer' })).toBeFalsy()
  await ui.press({ key: 'stop-answer' })
  await w.clock.advance(100)

  expect(await ui.find({ type: 'Text', text: Q.scope.text })).toBeTruthy()
  await ui.press({ key: 'draft-now' })
  expect(await ui.find({ key: 'create' })).toBeTruthy()

  const prompt = draftCalls(w)[0]!.prompt
  expect(prompt).toContain('it is twice as tall')
  expect(prompt).toContain('tests and the README')
  expect(prompt).not.toContain(Q.keep.text)
  expect(prompt).not.toContain(Q.scope.text)

  // One recorder per recording, one resident transcriber for both.
  const recorders = w.spawned.filter(a => a[0] === 'pw-record')
  const workers = w.spawned.filter(a => a.includes('-c') && a.some(x => x.includes('WhisperModel')))
  expect(recorders).toHaveLength(2)
  expect(workers).toHaveLength(1)
  expect(w.argv.filter(a => a[0] === 'pkill' && a[1] === '-INT' && a[3] === recorders[1]!.at(-1))).toHaveLength(1)
  await ui.unmount()
})

test('spoken answer failure keeps the answers', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance, Q.done)
  w.transcribe = wav => (wav.endsWith('/answer.wav') ? { error: 'decoder broke' } : { text: 'the band button should be bigger' })
  const ui = await openPane($)
  await recordNote(ui, w)

  await ui.input({ key: 'answer', text: 'it is twice as tall', kind: 'submit' })
  await ui.press({ key: 'speak-answer' })
  await ui.press({ key: 'stop-answer' })
  await w.clock.advance(100)

  expect(await ui.find({ type: 'Text', text: /decoder broke/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Question 2 of 2/ })).toBeTruthy()
  expect(w.logs.some(l => l.startsWith('voice-issue: spoken answer failed: '))).toBe(true)
  const answerWav = w.spawned.filter(a => a[0] === 'pw-record')[1]!.at(-1) ?? ''
  expect(w.argv).toContainEqual(['rm', '-rf', answerWav.slice(0, answerWav.lastIndexOf('/'))])

  // The slot is free: a second try records again.
  await ui.press({ key: 'speak-answer' })
  expect(w.spawned.filter(a => a[0] === 'pw-record')).toHaveLength(3)
  await ui.press({ key: 'stop-answer' })
  await w.clock.advance(100)

  await ui.press({ key: 'draft-now' })
  expect(draftCalls(w)[0]!.prompt).toContain('it is twice as tall')
  await ui.unmount()
})

test('draft prompt keeps the downstream headings', SLOW, async ($, on) => {
  const w = world(on)
  const ui = await openPane($)
  await recordNote(ui, w)

  const system = draftCalls(w)[0]!.system
  const headings = [
    '## Summary',
    '## Who is affected and where',
    '## What the change does',
    "## How we'll know it works",
    '## What it must not break',
    '## Out of scope',
    '## Definition of done',
    '## Context',
    '## Steps to reproduce',
    '## Open questions',
  ]
  const at = headings.map(h => system.indexOf(`"${h}"`))
  expect(at.every(i => i >= 0)).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
  expect(system).toContain('_Not covered in the note; settle this in planning._')
  await ui.unmount()
})

test('created issue carries the answers', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance, Q.done)
  const ui = await openPane($)
  await recordNote(ui, w)
  await ui.input({ key: 'answer', text: 'it is twice as tall', kind: 'submit' })
  await ui.press({ key: 'skip' })
  await ui.press({ key: 'create' })

  const body = w.issueBody ?? ''
  const details = body.indexOf('<details><summary>Original voice note</summary>')
  expect(details).toBeGreaterThanOrEqual(0)
  const note = body.slice(details)
  expect(note).toContain('the band button should be bigger')
  expect(note).toContain(`${Q.acceptance.text}`)
  expect(note).toContain('it is twice as tall')
  expect(note).toContain(`${Q.done.text}`)
  expect(note).toContain('_skipped_')
  await ui.unmount()
})

test('revise keeps the answers', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance)
  const ui = await openPane($)
  await recordNote(ui, w)
  await ui.input({ key: 'answer', text: 'it is twice as tall', kind: 'submit' })
  await ui.input({ key: 'revise', text: 'it is a bug', kind: 'submit' })

  const revise = draftCalls(w).at(-1)?.prompt ?? ''
  expect(revise).toContain('Revise it as asked: it is a bug')
  expect(revise).toContain(Q.acceptance.text)
  expect(revise).toContain('it is twice as tall')
  await ui.unmount()
})

test('band offers the questions while they are open', SLOW, async ($, on) => {
  const w = world(on)
  w.questions = asks(Q.acceptance)
  await $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount(BAND)
  await band.press({ key: 'band-speak' })
  await band.press({ key: 'band-stop' })
  await w.clock.advance(100)
  expect(await band.find({ key: 'band-questions' })).toBeTruthy()
  await band.unmount()
})

// ── Start work ───────────────────────────────────────────────────────────

test('Start work submits the issue prompt', SLOW, async ($, on) => {
  const w = world(on)
  const ui = await openPane($)
  await recordNote(ui, w)
  await ui.press({ key: 'create' })

  await Promise.allSettled([ui.press({ key: 'start' }), ui.press({ key: 'start' })])
  expect(w.submitted).toHaveLength(1)
  expect(w.submitted[0]).toContain('Work on issue #42 in o/r: "Make the band button bigger"')
  expect(w.submitted[0]).toContain('gh issue view 42 --repo o/r --comments')
  expect(w.closed).toContain('voice-issue')
  await ui.unmount()
})

test('Start work dropped keeps the issue', SLOW, async ($, on) => {
  const w = world(on)
  w.submit = () => ({ drop: 'stopped' })
  const ui = await openPane($)
  await recordNote(ui, w)
  await ui.press({ key: 'create' })
  await ui.press({ key: 'start' })

  expect(await ui.find({ type: 'Text', text: /Created https:\/\/github.com\/o\/r\/issues\/42/ })).toBeTruthy()
  expect(await ui.find({ key: 'start' })).toBeTruthy()
  expect(w.toasts).toContain("Couldn't start work: stopped")
  expect(w.logs).toContain('voice-issue: start work dropped for https://github.com/o/r/issues/42: stopped')
  expect(w.closed).toHaveLength(0)
  await ui.unmount()
})
