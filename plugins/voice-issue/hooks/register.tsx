import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register } from 'claude-code'

import type { Draft, Question, Section, Session } from '../types'

const PANE = 'voice-issue'
const TITLE = 'Voice → issue'
const SETUP_HINT = 'Run /voice-issue setup to install what is missing.'
const MAX_QUESTIONS = 5

const EMPTY: Session = {
  phase: 'idle',
  repo: null,
  transcript: '',
  questions: [],
  at: 0,
  answering: null,
  answerError: null,
  notice: null,
  draft: null,
  url: null,
  error: null,
  setupLog: [],
  isSetupDone: false,
}

// Bump the tag when Session's fields change: it declines what an earlier version stored.
const session = atom({ plugin: 'voice-issue', key: 'session' } as const, EMPTY, {
  shape: 'session-3',
})

// Each section a follow-up question may fill, named by the issue heading it fills.
const SECTIONS: Record<Section, string> = {
  acceptance: "How we'll know it works",
  done: 'Definition of done',
  'must-not-break': 'What it must not break',
  'out-of-scope': 'Out of scope',
  affected: 'Who is affected and where',
}

// The resident transcriber. argv: socket path, model name, idle seconds.
// Loads the model once, prints "ready", then answers one WAV path per connection with a
// JSON line. It exits by itself after the idle time, so nothing outlives a crashed session.
// The WAV (16 kHz mono s16) is read with the standard library: no PyAV needed.
const WORKER = `
import json, os, socket, sys, wave
import numpy as np
from faster_whisper import WhisperModel
path, name, idle = sys.argv[1], sys.argv[2], float(sys.argv[3])
model = WhisperModel(name, device="cpu", compute_type="int8")
try:
    os.unlink(path)
except FileNotFoundError:
    pass
server = socket.socket(socket.AF_UNIX)
server.bind(path)
os.chmod(path, 0o600)
server.listen(1)
server.settimeout(idle)
print("ready", flush=True)
try:
    while True:
        try:
            conn, _ = server.accept()
        except socket.timeout:
            break
        with conn:
            wav = conn.makefile().readline().strip()
            try:
                with wave.open(wav) as w:
                    audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
                segments, _ = model.transcribe(audio, language="en", vad_filter=True)
                reply = {"text": " ".join(s.text.strip() for s in segments).strip()}
            except Exception as err:
                reply = {"error": str(err)}
            conn.sendall((json.dumps(reply) + "\\n").encode())
finally:
    server.close()
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
`

// Asks the worker for one transcript. argv: socket path, WAV path. Imports nothing heavy.
const CLIENT = `
import socket, sys
s = socket.socket(socket.AF_UNIX)
s.settimeout(600)
s.connect(sys.argv[1])
s.sendall((sys.argv[2] + "\\n").encode())
print(s.makefile().readline().strip())
`

// The questions prompt starts with these words; the tests tell the two model calls apart by them.
const QUESTIONS = `You ask the follow-up questions that turn a spoken voice note into a GitHub issue
ready for planning. The note was transcribed by speech recognition. Find what a planner
would need that the note does not say, and ask the speaker for it.

Answer with one JSON object and nothing else:
{"questions": [{"section": string, "text": string}]}

- section is one of:
  "acceptance" (acceptance criteria: observable outcomes that show the change works),
  "done" (definition of done: what must be finished beyond the acceptance criteria, such as
    tests, docs, a version bump, a release or a rollout),
  "must-not-break" (existing behaviour, users or integrations that must keep working),
  "out-of-scope" (out of scope: what this change deliberately leaves out),
  "affected" (who is affected and where: who notices the change and which part of the
    product or code it touches).
- Ask only about sections the note does not already answer. Ask about acceptance criteria
  and the definition of done unless the note states them plainly.
- At most 5 questions, the most important first, one per section.
- Each question is one short sentence the speaker can answer aloud in a few words; give a
  concrete example from the note where it helps.
- Answer {"questions": []} when the note already covers every section.`

const NOT_COVERED = '_Not covered in the note; settle this in planning._'

const SYSTEM = `You turn a spoken voice note, and the speaker's answers to follow-up questions, into
a GitHub issue. The note and the answers were transcribed by speech recognition or typed,
so fix obvious mis-hearings of technical words, drop filler and false starts, and keep
every concrete fact the speaker gave (names, paths, numbers, error text). Never invent
facts, steps or requirements the speaker did not say.

Write the issue in English.

Answer with one JSON object and nothing else:
{"title": string, "body": string, "labels": string[]}

- title: imperative or descriptive, under 72 characters, no trailing period.
- body: GitHub Markdown that someone can take straight into planning. Keep it short and
  plain; it is a starting point for a plan, not the plan. Sections, in this order:
  "## Summary" (one or two sentences; always present),
  "## Who is affected and where" (always present: who notices the change and which part
    of the product or code it touches),
  "## What the change does" (always present: the behaviour after the change, in a few
    bullets; for a bug, what happens now and what should happen instead),
  "## How we'll know it works" (always present: the acceptance criteria, a "- [ ]"
    checklist of observable outcomes someone could check by hand or with a test),
  "## What it must not break" (always present: existing behaviour, users or integrations
    that must keep working),
  "## Out of scope" (always present: what this change deliberately leaves out),
  "## Definition of done" (always present: a "- [ ]" checklist of what must be finished
    beyond the acceptance criteria, such as tests, docs, a version bump, a release),
  "## Context" (optional: why, background, where it happens),
  "## Steps to reproduce" (optional, numbered, for bugs),
  "## Open questions" (optional: things the speaker was unsure about).
  The six sections after Summary are always present even when neither the note nor an
  answer says anything for them: then write exactly "${NOT_COVERED}" as the section
  body instead of guessing. Only fill them from what the speaker said, in the note or in
  an answer, or what follows directly from it; omit the optional sections when there is
  no material for them.
- labels: zero or more names chosen ONLY from the repository's labels listed in the prompt.`

type Running = { wav: string; ended: Promise<void> }
type Worker = { sock: string; ready: Promise<void> }

let whisperModel = 'small.en'
let draftModel = 'sonnet'
let idleMinutes = 10
let recording: Running | null = null
let worker: Worker | null = null
let labels: string[] = []
let python: string | null = null

// faster-whisper lives in its own venv on a Python that has wheels for every dependency
// (onnxruntime trails new Python releases; pip then backtracks into building old PyAV from source).
const VENV_PYTHON_VERSION = '3.13'

async function venvDir($: Engine) {
  const r = await tryRun($, ['sh', '-c', 'printf %s "${XDG_DATA_HOME:-$HOME/.local/share}/voice-issue/venv"'])
  return r.stdout.trim()
}

// The venv's Python when setup has created it, otherwise the system python3 (an earlier
// install with pip --user still works).
async function pythonFor($: Engine) {
  if (python) return python
  const venv = `${await venvDir($)}/bin/python`
  python = (await tryRun($, ['test', '-x', venv])).exitCode === 0 ? venv : 'python3'
  return python
}

function set($: Engine, patch: Partial<Session>) {
  return update($, session, s => ({ ...s, ...patch }))
}

async function fail($: Engine, error: string) {
  await set($, { phase: 'error', error })
}

async function open($: Engine) {
  await $.ui.open({ id: PANE, title: TITLE, focus: true })
}

// Runs a command and never rejects: a command that cannot start reads as exit code 127.
async function tryRun($: Engine, argv: string[], timeoutMs = 30_000) {
  try {
    return await $.process.run(argv, { timeoutMs })
  } catch (err) {
    return { exitCode: 127, stdout: '', stderr: String(err) }
  }
}

function lastLines(text: string, n = 3) {
  return text.trim().split('\n').slice(-n).join('\n')
}

// A private temporary folder. Written for both GNU and BSD (macOS) mktemp: only the
// template form is portable, and macOS's $TMPDIR ends in a slash.
async function makeTempDir($: Engine): Promise<string | null> {
  const r = await tryRun($, ['sh', '-c', 'd="${TMPDIR:-/tmp}"; mktemp -d "${d%/}/voice-issue.XXXXXX"'])
  return r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

// macOS has no PipeWire, so it records with SoX (brew install sox); Linux uses pw-record.
// Both write a 16 kHz mono s16 WAV and finish its header on SIGINT.
let isMac: boolean | null = null
async function onMac($: Engine): Promise<boolean> {
  if (isMac === null) isMac = (await tryRun($, ['uname', '-s'])).stdout.trim() === 'Darwin'
  return isMac
}
async function recorderArgv($: Engine, wav: string): Promise<string[]> {
  return (await onMac($))
    ? ['rec', '-q', '-r', '16000', '-c', '1', '-b', '16', '-e', 'signed-integer', wav]
    : ['pw-record', '--rate', '16000', '--channels', '1', '--format', 's16', wav]
}

// Starts the resident transcriber unless it is running. Called when recording starts, so
// the model loads while the person speaks.
async function ensureWorker($: Engine): Promise<Worker> {
  if (worker) return worker
  const dir = await makeTempDir($)
  if (!dir) throw new Error('Could not create a folder for the transcriber socket.')
  const sock = `${dir}/whisper.sock`

  let markReady = () => {}
  let markFailed = (_: Error) => {}
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve
    markFailed = reject
  })
  ready.catch(() => {}) // a failure is reported where the transcript is awaited
  const me: Worker = { sock, ready }
  worker = me

  void (async () => {
    let stderr = ''
    let isReady = false
    try {
      const child = $.process.spawn({
        argv: [await pythonFor($), '-P', '-c', WORKER, sock, whisperModel, String(idleMinutes * 60)],
      })
      for await (const { stream, text } of child) {
        if (stream === 'stderr') stderr = (stderr + text).slice(-4000)
        else if (!isReady && text.includes('ready')) {
          isReady = true
          markReady()
        }
      }
    } catch (err) {
      stderr += String(err)
    } finally {
      if (worker === me) worker = null
      if (!isReady) markFailed(new Error(lastLines(stderr) || 'the transcriber exited before it was ready'))
    }
  })()
  return me
}

async function stopWorker($: Engine) {
  const running = worker
  worker = null
  if (running) await tryRun($, ['pkill', '-TERM', '-f', running.sock])
}

async function transcribe($: Engine, wav: string): Promise<string> {
  const w = await ensureWorker($)
  await w.ready
  const r = await tryRun($, [await pythonFor($), '-P', '-c', CLIENT, w.sock, wav], 600_000)
  if (r.exitCode !== 0) throw new Error(lastLines(r.stderr))
  const reply = JSON.parse(r.stdout) as { text?: string; error?: string }
  if (reply.error) throw new Error(reply.error)
  return (reply.text ?? '').trim()
}

// Starts the recorder on a fresh WAV in its own temporary folder and takes the one recording
// slot. onFail runs when the recorder cannot start; the slot is freed first, so a later
// recording is never silently refused.
async function startRecorder($: Engine, name: string, onFail: (error: string) => Promise<void>): Promise<boolean> {
  const tmp = await makeTempDir($)
  if (!tmp) {
    await onFail('Could not create a temporary file for the recording.')
    return false
  }
  const wav = `${tmp}/${name}`
  const argv = await recorderArgv($, wav)
  const me: Running = { wav, ended: Promise.resolve() }
  me.ended = (async () => {
    try {
      const child = $.process.spawn({ argv })
      for await (const _ of child) {
        // The recorder writes nothing we need; the loop is the child's life.
      }
    } catch (err) {
      if (recording === me) recording = null
      await onFail(`${argv[0]} could not start (${String(err)}). ${SETUP_HINT}`)
    }
  })()
  recording = me
  return true
}

// Stops the recording in the slot and transcribes it. SIGINT lets the recorder finish the
// WAV header; the spawn loop then ends by itself. The WAV's folder is removed either way.
async function stopRecorder($: Engine): Promise<string | null> {
  const running = recording
  if (!running) return null
  recording = null
  await tryRun($, ['pkill', '-INT', '-f', running.wav])
  await running.ended
  try {
    return await transcribe($, running.wav)
  } finally {
    void tryRun($, ['rm', '-rf', running.wav.slice(0, running.wav.lastIndexOf('/'))])
  }
}

async function start($: Engine) {
  if (recording) return
  await set($, { ...EMPTY, phase: 'recording' })

  const repo = await tryRun($, ['gh', 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])
  if (repo.exitCode !== 0) {
    return fail($, `This folder is not a GitHub repository gh can see: ${lastLines(repo.stderr)}`)
  }
  await set($, { repo: repo.stdout.trim() })
  void tryRun($, ['gh', 'label', 'list', '--limit', '200', '--json', 'name', '-q', '.[].name']).then(r => {
    labels = r.exitCode === 0 ? r.stdout.split('\n').map(l => l.trim()).filter(Boolean) : []
  })
  void ensureWorker($).catch(() => {})
  await startRecorder($, 'note.wav', error => fail($, error))
}

async function stop($: Engine) {
  if (!recording) return
  const pending = stopRecorder($)
  await set($, { phase: 'transcribing' })
  let transcript: string | null
  try {
    transcript = await pending
  } catch (err) {
    return fail($, `Transcription failed:\n${(err as Error).message}\n${SETUP_HINT}`)
  }
  if (!transcript) return fail($, 'Nothing was heard. Check the microphone and try again.')

  await set($, { transcript })
  await ask($, transcript)
}

// Asks the model what the note leaves out. No questions, or a failed call, goes straight to
// the draft: the questions help, but they never stand between the person and the issue.
async function ask($: Engine, transcript: string) {
  await set($, { phase: 'asking' })
  const reply = await $.model.complete({
    model: draftModel,
    system: QUESTIONS,
    prompt: `Voice note transcript:\n"""\n${transcript}\n"""`,
    maxTokens: 1000,
    effort: 'low',
    timeoutMs: 60_000,
  })
  const questions = reply.isAnswered ? parseQuestions(reply.text) : null
  if (!questions) {
    const reason = reply.isAnswered ? `unusable reply: ${reply.text.slice(0, 200)}` : reply.reason
    $.ui.log(`voice-issue: follow-up questions unavailable: ${reason}`)
    await set($, { notice: `Couldn't get follow-up questions (${reason}); drafted from the note.` })
    return draft($, null)
  }
  if (questions.length === 0) return draft($, null)
  await set($, { phase: 'refining', questions, at: 0 })
}

// Records the person's answer to the question shown and moves on; past the last, drafts.
async function answer($: Engine, patch: Partial<Question>) {
  const s = await read($, session)
  if (s.phase !== 'refining') return
  const questions = s.questions.map((q, i) => (i === s.at ? { ...q, ...patch } : q))
  const at = s.at + 1
  await set($, { questions, at, answerError: null })
  if (at >= questions.length) await draft($, null)
}

async function answerFailed($: Engine, error: string) {
  $.ui.log(`voice-issue: spoken answer failed: ${error}`)
  await set($, { answering: null, answerError: error })
}

async function speakAnswer($: Engine) {
  const s = await read($, session)
  if (recording || s.phase !== 'refining' || s.answering) return
  await set($, { answering: 'recording', answerError: null })
  void ensureWorker($).catch(() => {})
  await startRecorder($, 'answer.wav', error => answerFailed($, error))
}

async function stopAnswer($: Engine) {
  if (!recording) return
  const pending = stopRecorder($)
  await set($, { answering: 'transcribing' })
  let text: string | null
  try {
    text = await pending
  } catch (err) {
    return answerFailed($, `Transcription failed: ${(err as Error).message}. Type the answer, or ${SETUP_HINT.toLowerCase()}`)
  }
  if (!text) return answerFailed($, 'Nothing was heard. Try again, or type the answer.')
  await set($, { answering: null })
  await answer($, { answer: text })
}

// The questions that were put to the person, with what they said; for the draft and the issue.
function asked(s: Session): Question[] {
  return s.questions.filter(q => q.answer !== null || q.isSkipped)
}

async function draft($: Engine, revise: string | null) {
  await set($, { phase: 'drafting' })
  const s = await read($, session)
  const answers = asked(s).filter(q => q.answer !== null)
  const prompt = [
    `Repository labels: ${labels.length ? labels.join(', ') : '(none; return an empty list)'}`,
    `Voice note transcript:\n"""\n${s.transcript}\n"""`,
    answers.length
      ? `Follow-up answers from the speaker:\n${answers
          .map(q => `- Q (${SECTIONS[q.section]}): ${q.text}\n  A: ${q.answer}`)
          .join('\n')}`
      : '',
    revise && s.draft ? `Current draft:\n${JSON.stringify(s.draft)}\n\nRevise it as asked: ${revise}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  const reply = await $.model.complete({
    model: draftModel,
    system: SYSTEM,
    prompt,
    maxTokens: 3000,
    effort: 'low',
    timeoutMs: 120_000,
  })
  if (!reply.isAnswered) return fail($, `Drafting failed: ${reply.reason}`)

  const parsed = parseDraft(reply.text, labels)
  if (!parsed) return fail($, `The model did not return a usable issue:\n${reply.text.slice(0, 400)}`)
  await set($, { phase: 'review', draft: parsed })
}

async function create($: Engine) {
  const s = await read($, session)
  if (!s.draft) return
  await set($, { phase: 'creating' })
  const qa = asked(s)
    .map(q => `- *${q.text}* (${SECTIONS[q.section]})\n  ${q.answer ?? '_skipped_'}`)
    .join('\n')
  const note = qa ? `${s.transcript}\n\n**Follow-up questions**\n\n${qa}` : s.transcript
  const body = `${s.draft.body.trim()}\n\n<details><summary>Original voice note</summary>\n\n${note}\n\n</details>\n`
  const argv = ['gh', 'issue', 'create', '--title', s.draft.title, '--body-file', '-']
  for (const label of s.draft.labels) argv.push('--label', label)
  const made = await $.process.run(argv, { stdin: body, timeoutMs: 60_000 })
  if (made.exitCode !== 0) return fail($, `gh issue create failed: ${made.stderr.trim()}`)
  const url = made.stdout.trim().split('\n').pop() ?? ''
  await set($, { phase: 'done', url })
  $.ui.toast(`Issue created: ${url}`)
  $.ui.log(`voice-issue: created ${url}`)
}

// Hands the created issue to this session with the prompt issue-picker uses, so whichever
// planning skill is installed (start-change, rubato) picks it up. The pane closes and the
// session resets only once the prompt has entered; a dropped prompt leaves the issue shown.
let isStarting = false
async function startWork($: Engine) {
  const s = await read($, session)
  if (isStarting || s.phase !== 'done' || !s.url || !s.repo || !s.draft) return
  const n = Number(/\/issues\/(\d+)\/?$/.exec(s.url)?.[1])
  if (!n) return
  isStarting = true
  try {
    const text =
      `Work on issue #${n} in ${s.repo}: "${s.draft.title}". Read it first with ` +
      `\`gh issue view ${n} --repo ${s.repo} --comments\`, then make a plan and check it with me ` +
      'before you change any code.'
    const r = await $.prompt.submit({ text })
    if ('drop' in r) {
      $.ui.log(`voice-issue: start work dropped for ${s.url}: ${r.drop}`)
      $.ui.toast(`Couldn't start work: ${r.drop}`)
      return
    }
    await $.ui.close({ id: PANE })
    await set($, EMPTY)
  } finally {
    isStarting = false
  }
}

async function speak($: Engine) {
  await open($)
  await start($)
}

async function note($: Engine, line: string) {
  await update($, session, s => ({ ...s, setupLog: [...s.setupLog, line] }))
}

// Makes sure faster-whisper imports, preferring a uv-managed venv on Python 3.13 and falling
// back to pip install --user on the system python3 when uv is not installed.
async function installWhisper($: Engine): Promise<boolean> {
  const check = ['-P', '-c', 'import faster_whisper, numpy']
  const dir = await venvDir($)
  const venv = `${dir}/bin/python`
  if ((await tryRun($, [venv, ...check])).exitCode === 0) {
    python = venv
    await note($, `✓ faster-whisper installed (${dir})`)
    return true
  }

  if ((await tryRun($, ['uv', '--version'])).exitCode === 0) {
    await note($, `… creating a Python ${VENV_PYTHON_VERSION} venv in ${dir} and installing faster-whisper`)
    const mk = await tryRun($, ['uv', 'venv', '--allow-existing', '--python', VENV_PYTHON_VERSION, dir], 600_000)
    if (mk.exitCode !== 0) {
      await note($, `✗ uv venv failed: ${lastLines(mk.stderr, 2)}`)
      return false
    }
    const pip = await tryRun($, ['uv', 'pip', 'install', '--python', venv, 'faster-whisper'], 600_000)
    if (pip.exitCode !== 0) {
      await note($, `✗ uv pip install failed: ${lastLines(pip.stderr, 2)}`)
      return false
    }
    python = venv
    await note($, '✓ faster-whisper installed')
    return true
  }

  const sys = await tryRun($, ['python3', ...check])
  if (sys.exitCode === 0) {
    python = 'python3'
    await note($, '✓ faster-whisper installed (system python3)')
    return true
  }
  if (sys.exitCode === 127) {
    await note($, '✗ neither uv nor python3 found: install uv (https://docs.astral.sh/uv/)')
    return false
  }
  await note($, '… uv not found; trying pip install --user faster-whisper on the system python3')
  const pip = await tryRun($, ['python3', '-m', 'pip', 'install', '--user', 'faster-whisper'], 600_000)
  if (pip.exitCode === 0) {
    python = 'python3'
    await note($, '✓ faster-whisper installed')
    return true
  }
  await note($, `✗ pip install failed: ${lastLines(pip.stderr, 2)}`)
  await note($, '  If your python3 is very new, its wheels may be missing: install uv and run setup again.')
  return false
}

// Checks every requirement, installs faster-whisper if it is missing and downloads the model,
// so the first recording does not stall on a 500 MB download.
async function setup($: Engine) {
  await set($, { ...EMPTY, phase: 'setup' })
  let isOk = true

  if (await onMac($)) {
    const sox = await tryRun($, ['rec', '--version'])
    if (sox.exitCode === 0) {
      await note($, '✓ rec (SoX) found')
      await note($, '  macOS asks once for microphone access for your terminal app; if notes come out empty,')
      await note($, '  allow it in System Settings → Privacy & Security → Microphone.')
    } else {
      isOk = false
      await note($, '✗ rec not found: install SoX (brew install sox)')
    }
  } else {
    const pw = await tryRun($, ['pw-record', '--version'])
    if (pw.exitCode === 0) await note($, '✓ pw-record (PipeWire) found')
    else {
      isOk = false
      await note($, '✗ pw-record not found: install PipeWire tools (Fedora: sudo dnf install pipewire-utils)')
    }
  }

  const gh = await tryRun($, ['gh', 'auth', 'status'])
  if (gh.exitCode === 0) await note($, '✓ gh is logged in')
  else {
    isOk = false
    await note($, gh.exitCode === 127 ? '✗ gh not found: install the GitHub CLI' : '✗ gh is not logged in: run gh auth login')
  }

  if (!(await installWhisper($))) isOk = false
  const py = await pythonFor($)

  if (isOk) {
    await note($, `… downloading the ${whisperModel} model (once; about 75 MB to 3 GB by size)`)
    const dl = await tryRun(
      $,
      [py, '-P', '-c', 'import sys\nfrom faster_whisper import download_model\ndownload_model(sys.argv[1])', whisperModel],
      600_000,
    )
    if (dl.exitCode === 0) await note($, `✓ ${whisperModel} model ready`)
    else {
      isOk = false
      await note($, `✗ model download failed: ${lastLines(dl.stderr, 2)}`)
    }
  }

  await note($, isOk ? 'All set.' : 'Fix the ✗ lines above, then run /voice-issue setup again.')
  await set($, { isSetupDone: true })
}

export const register: Register = (on, options) => {
  const pick = (value: unknown, allowed: string[], fallback: string) =>
    allowed.includes(String(value)) ? String(value) : fallback
  whisperModel = pick(options.whisperModel, ['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3'], 'small.en')
  draftModel = pick(options.draftModel, ['haiku', 'sonnet', 'opus'], 'sonnet')
  idleMinutes = Math.max(1, Number(options.idleMinutes ?? 10))
  recording = null
  worker = null
  labels = []
  python = null
  isStarting = false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'voice-issue',
      description: 'Speak a note and turn it into a structured GitHub issue ("setup" checks and installs what it needs)',
      argumentHint: '[setup]',
    })
    // A reload drops the recorder and the transcriber; clear any step left half done. The
    // questions live in the atom, so they survive; only an answer being recorded is dropped.
    const s = await read($, session)
    if (s.phase === 'refining') {
      const live = recording
      recording = null
      if (live) await tryRun($, ['pkill', '-INT', '-f', live.wav])
      if (s.answering) await set($, { answering: null })
    } else if (s.phase !== 'review' && s.phase !== 'done') await set($, EMPTY)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await stopWorker($)
    return next(e)
  })

  on('command.run', { command: 'voice-issue' }, async ($, e) => {
    await open($)
    if (e.args.trim() === 'setup') {
      void setup($)
      return { text: 'Checking what voice-issue needs; progress is in the Voice → issue pane.' }
    }
    void start($)
    return { text: 'Recording. Press s in the Voice → issue pane to stop.' }
  })

  // A one-line band above the prompt: the always-there button.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const s = await read($, session)

    if (s.phase === 'recording') {
      return (
        <Box gap={1}>
          <Text color="red">● Recording</Text>
          <Button key="band-stop" label="■ Stop" variant="primary" onPress={() => void stop($)} />
        </Box>
      )
    }
    if (s.phase === 'transcribing' || s.phase === 'asking' || s.phase === 'drafting' || s.phase === 'creating') {
      return <Text dimColor>🎙 {s.phase}…</Text>
    }
    if (s.phase === 'refining') {
      if (s.answering === 'recording') {
        return (
          <Box gap={1}>
            <Text color="red">● Recording your answer</Text>
            <Button key="band-stop-answer" label="■ Stop answer" variant="primary" onPress={() => void stopAnswer($)} />
          </Box>
        )
      }
      return (
        <Box gap={1}>
          <Text dimColor>🎙 Question {Math.min(s.at + 1, s.questions.length)} of {s.questions.length}:</Text>
          <Button key="band-questions" label="Answer questions" onPress={() => void open($)} />
        </Box>
      )
    }
    if (s.phase === 'setup' && !s.isSetupDone) return <Text dimColor>🎙 setting up…</Text>
    if (s.phase === 'review') {
      return (
        <Box gap={1}>
          <Text dimColor>🎙 Draft ready:</Text>
          <Button key="band-review" label="Review issue" onPress={() => void open($)} />
        </Box>
      )
    }
    return <Button key="band-speak" label="🎙 Speak an issue" onPress={() => void speak($)} />
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
    const s = await read($, session)
    const repo = s.repo ? <Text dimColor>Repository: {s.repo}</Text> : null

    switch (s.phase) {
      case 'idle':
        return (
          <Box flexDirection="column" gap={1}>
            <Text>Speak a bug, idea or task; you review the issue before it is created.</Text>
            <Button key="rec" label="Record" hotkey="r" variant="primary" autoFocus onPress={() => void start($)} />
          </Box>
        )
      case 'setup':
        return (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              {s.setupLog.map(line => (
                <Text color={line.startsWith('✗') ? 'red' : undefined} dimColor={line.startsWith('…')}>
                  {line}
                </Text>
              ))}
            </Box>
            {s.isSetupDone && (
              <Button key="rec" label="Record" hotkey="r" variant="primary" autoFocus onPress={() => void start($)} />
            )}
          </Box>
        )
      case 'recording':
        return (
          <Box flexDirection="column" gap={1}>
            {repo}
            <Text color="red">● Recording… speak now.</Text>
            <Button key="stop" label="Stop" hotkey="s" variant="primary" autoFocus onPress={() => void stop($)} />
          </Box>
        )
      case 'transcribing':
        return <Text dimColor>Transcribing locally with faster-whisper ({whisperModel})…</Text>
      case 'asking':
        return (
          <Box flexDirection="column" gap={1}>
            <Text dimColor>Looking for what the note leaves out…</Text>
            <Text dimColor>Heard: {s.transcript}</Text>
          </Box>
        )
      case 'refining': {
        const q = s.questions[s.at]
        if (!q) return <Text dimColor>Drafting…</Text>
        return (
          <Box flexDirection="column" gap={1}>
            {repo}
            <Text dimColor>
              Question {s.at + 1} of {s.questions.length} · {SECTIONS[q.section]}
            </Text>
            <Text bold>{q.text}</Text>
            {s.answerError && <Text color="red">{s.answerError}</Text>}
            {s.answering === 'recording' ? (
              <Box flexDirection="column" gap={1}>
                <Text color="red">● Recording your answer… speak now.</Text>
                <Button key="stop-answer" label="Stop answer" hotkey="s" variant="primary" autoFocus onPress={() => void stopAnswer($)} />
              </Box>
            ) : s.answering === 'transcribing' ? (
              <Text dimColor>Transcribing your answer…</Text>
            ) : (
              <Box flexDirection="column" gap={1}>
                <Input
                  key="answer"
                  autoFocus
                  label="Your answer"
                  placeholder="Type it, or speak it"
                  submitLabel="Next"
                  onSubmit={text => {
                    if (text.trim()) void answer($, { answer: text.trim() })
                  }}
                />
                <Box gap={2}>
                  <Button key="speak-answer" label="🎙 Speak answer" hotkey="v" variant="primary" onPress={() => void speakAnswer($)} />
                  <Button key="skip" label="Skip" hotkey="k" onPress={() => void answer($, { isSkipped: true })} />
                  <Button key="draft-now" label="Draft now" hotkey="d" onPress={() => void draft($, null)} />
                </Box>
              </Box>
            )}
          </Box>
        )
      }
      case 'drafting':
        return (
          <Box flexDirection="column" gap={1}>
            <Text dimColor>Drafting the issue with {draftModel}…</Text>
            <Text dimColor>Heard: {s.transcript}</Text>
          </Box>
        )
      case 'creating':
        return <Text dimColor>Creating the issue…</Text>
      case 'done':
        return (
          <Box flexDirection="column" gap={1}>
            <Text color="green">Created {s.url}</Text>
            <Box gap={2}>
              <Button key="start" label="Start work" hotkey="w" variant="primary" autoFocus onPress={() => void startWork($)} />
              <Button key="again" label="Record another" hotkey="r" onPress={() => void start($)} />
            </Box>
          </Box>
        )
      case 'error':
        return (
          <Box flexDirection="column" gap={1}>
            <Text color="red">{s.error}</Text>
            <Box gap={2}>
              <Button key="again" label="Record again" hotkey="r" autoFocus onPress={() => void start($)} />
              <Button key="setup" label="Run setup" hotkey="u" onPress={() => void setup($)} />
            </Box>
          </Box>
        )
      case 'review': {
        const d = s.draft
        if (!d) return <Text dimColor>No draft.</Text>
        return (
          <Box flexDirection="column" gap={1}>
            {repo}
            <Text bold>{d.title}</Text>
            {d.labels.length > 0 && <Text dimColor>Labels: {d.labels.join(', ')}</Text>}
            {s.notice && <Text dimColor>{s.notice}</Text>}
            <Markdown text={d.body} />
            <Input
              key="revise"
              label="Change something"
              placeholder="e.g. it's a bug, not a feature; add that it only fails on Safari"
              submitLabel="Revise"
              onSubmit={text => {
                if (text.trim()) void draft($, text.trim())
              }}
            />
            <Box gap={2}>
              <Button key="create" label="Create issue" hotkey="c" variant="primary" autoFocus onPress={() => void create($)} />
              <Button key="redo" label="Re-record" hotkey="r" onPress={() => void start($)} />
              <Button key="discard" label="Discard" hotkey="d" onPress={() => void set($, EMPTY)} />
            </Box>
          </Box>
        )
      }
    }
  })
}

// The questions in a reply, at most MAX_QUESTIONS, unknown sections dropped; null when the
// reply holds no questions list at all.
function parseQuestions(text: string): Question[] | null {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  if (from < 0 || to <= from) return null
  try {
    const raw = JSON.parse(text.slice(from, to + 1)) as { questions?: unknown }
    if (!Array.isArray(raw.questions)) return null
    return raw.questions
      .filter(
        (q): q is { section: Section; text: string } =>
          typeof q === 'object' && q !== null &&
          typeof (q as { section?: unknown }).section === 'string' &&
          Object.hasOwn(SECTIONS, (q as { section: string }).section) &&
          typeof (q as { text?: unknown }).text === 'string' &&
          (q as { text: string }).text.trim() !== '',
      )
      .slice(0, MAX_QUESTIONS)
      .map(q => ({ section: q.section, text: q.text.trim(), answer: null, isSkipped: false }))
  } catch {
    return null
  }
}

function parseDraft(text: string, known: readonly string[]): Draft | null {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  if (from < 0 || to <= from) return null
  try {
    const raw = JSON.parse(text.slice(from, to + 1)) as Partial<Draft>
    if (typeof raw.title !== 'string' || typeof raw.body !== 'string') return null
    const allowed = new Set(known)
    const labels = Array.isArray(raw.labels)
      ? raw.labels.filter((l): l is string => typeof l === 'string' && allowed.has(l))
      : []
    return { title: raw.title.trim().slice(0, 200), body: raw.body, labels }
  } catch {
    return null
  }
}
