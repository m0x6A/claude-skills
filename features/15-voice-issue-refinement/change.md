---
feature: 15-voice-issue-refinement
issue: 15
title: Add follow-up refinement questions to speak-to-issue skill
track: small
status: approved            # proposed | approved (a person approved it) | implemented
date: 2026-12-01
author: Mattias Jonsson
produced_by: { model: claude-opus-5-5, model_name: Claude Opus 5.5, tool: Claude Code CLI (auto mode), effort: low }
review: { small: passed, by: design-reviewer, date: 2026-12-01 }
touches: [voice-issue]
---

# Add follow-up refinement questions to speak-to-issue skill

Issue: #15 · Track: small · Branch: `feature/15-voice-issue-refinement`

## 1. Problem

`voice-issue` drafts an issue straight from one spoken note. When the note skips acceptance
criteria, definition of done or what must not break, the issue says "_Not covered in the note;
settle this in planning._" and the gap moves into planning. The issue asks for a workflow of
**speak → refine → development thread**: after the note, the mod asks follow-up questions, so the
issue it creates can go into `feature-workflow` (`start-change`, `change-design`, `feature-design`)
and `rubato` without manual rework.

Settled in planning (2026-12-01, by the issue author), answering the issue's open questions:

- Follow-up questions come **before** the draft.
- Downstream needs (read from the skills): `rubato` §4 and `change-design` §1 read *What the change
  does*, *How we'll know it works* (the acceptance criteria, copied verbatim as AC1, AC2…) and *What it
  must not break*. `feature-design` Stage 0 asks for *Who is affected*, *Acceptance criteria* and *Out
  of scope*. `start-change` sizes the track from the projects and parts touched. So the issue gains
  **Who is affected and where**, **Out of scope** and **Definition of done**, and keeps the three
  existing planning headings word for word.
- The development thread starts from the finished issue with a **Start work** button.

**Acceptance criteria** (from the issue)

- [ ] **AC1** — After a voice note, the skill asks follow-up questions instead of producing the issue immediately.
- [ ] **AC2** — The follow-ups include acceptance criteria and definition of done.
- [ ] **AC3** — The final issue includes everything the downstream skills need to start work.
- [ ] **AC4** — The issue can be passed into the feature skill and other related skills without manual rework.

Prior art: a51b71a "voice-issue: draft issues that are ready to take into planning" added the three
planning sections and the "Not covered" marker; this change keeps both. `issue-picker`'s
`startPrompt` (`plugins/issue-picker/hooks/register.tsx:155`) is the wording a started session
gets; Start work reuses it.

## 2. Spec

### 2.1 What the change does

- **S1** — When a person stops recording and the note is transcribed, the pane shows follow-up
  questions one at a time (at most five) instead of a draft. Each question names the section it
  fills.
- **S2** — The questions target what the note left out, drawn from: acceptance criteria (how we'll
  know it works), definition of done, what must not break, out of scope, and who is affected and
  where. A section the note already covers gets no question. When the note covers everything, there
  are no questions and the draft appears as today.
- **S3** — When the person answers a question, either by typing or with **🎙 Speak answer** (recorded
  and transcribed locally like the note), the answer is kept and the next question shows. **Skip**
  moves on with no answer. **Draft now** stops asking and drafts with the answers so far. While a
  spoken answer is recording, the pane offers only **Stop answer**; Skip, Draft now and typing come
  back when it stops. A spoken answer that fails to record or transcribe keeps the person on the same
  question with the error under it and every earlier answer intact.
- **S4** — When the draft is written, it uses the note plus every answer, and its body has these
  sections in order: Summary · Who is affected and where · What the change does · How we'll know it
  works (a `- [ ]` checklist of acceptance criteria) · What it must not break · Out of scope ·
  Definition of done (a `- [ ]` checklist) · then the optional Context, Steps to reproduce and Open
  questions. A planning section that neither the note nor an answer covers still reads
  "_Not covered in the note; settle this in planning._". Nothing is invented. Every draft call,
  including a Revise in review, carries the note and every answer.
- **S5** — When the issue is created, the collapsed "Original voice note" section holds the
  transcript and the follow-up questions with their answers (skipped ones marked skipped).
- **S6** — When the issue has been created, the pane offers **Start work**. Pressing it submits, in
  this session, `Work on issue #<n> in <repo>: "<title>". Read it first with
  \`gh issue view <n> --repo <repo> --comments\`, then make a plan and check it with me before you
  change any code.`, so `start-change` or `rubato` picks it up. Only once the prompt is accepted does
  the pane close and the session reset. If the submit is dropped (a hook, a standing Stop or a host
  limit refuses it), the pane stays on the created issue with its URL, and a toast gives the reason.
  A second press while the first is in flight does nothing.
- **S7** — When the questions call fails or returns nothing usable, the mod drafts from the note
  alone, as today, and says so in one dim line in the pane and in the debug log.

### 2.2 How we'll know it works

All tests in `plugins/voice-issue/tests/register.test.tsx`, run with `claude plugin test plugins/voice-issue`.

| Proves | Evidence | Kind |
|---|---|---|
| S1, AC1 | `asks follow-up questions before drafting`: after Stop, the pane shows question 1 and no `create` button; `model.complete` was called once, with the questions prompt | mod test |
| S2, AC2 | `questions prompt asks about the planning gaps`: the system prompt of the first call names acceptance criteria, definition of done, must not break, out of scope and who is affected, and caps at five; `no questions goes straight to the draft`: a `{"questions":[]}` reply lands in `review` | mod test |
| S3 | `typed, skipped and spoken answers`: type an answer, skip one, speak one (fake recorder and worker), press Draft now; the draft call's prompt contains the two answers and not the skipped question's answer; while the answer records, only `stop-answer` is on the pane; `spoken answer failure keeps the answers`: the worker replies `{"error": …}`, the phase stays `refining`, the typed answer is kept, `ui.log` got `voice-issue: spoken answer failed`, the answer's temp folder is removed and a later Speak answer spawns the recorder again | mod test |
| S4, AC3, AC4 | `draft prompt keeps the downstream headings`: the drafting system prompt contains each of the ten headings verbatim and in order, and the "Not covered" marker; Manual check in §6: a created issue fed to `/start-change` reaches §1 with AC1… numbered without edits | mod test + manual |
| S5 | `created issue carries the answers`: the `gh issue create` stdin holds the transcript and each Q/A pair inside the `<details>` block | mod test |
| S6 | `Start work submits the issue prompt`: after `done` with url `https://github.com/o/r/issues/42`, pressing `start` twice submits once, with text containing `Work on issue #42 in o/r` and `gh issue view 42 --repo o/r --comments`, then closes the pane; `Start work dropped keeps the issue`: `prompt.submit` returns `{ drop: "stopped" }`, the phase stays `done` with the URL, a toast shows, `ui.log` got `voice-issue: start work dropped for …` | mod test |
| S7 | `questions failure falls back to the draft`: `model.complete` for questions returns `isAnswered: false`; the flow reaches `review` and the pane shows the fallback line; `ui.log` got `voice-issue: follow-up questions unavailable` | mod test |

### 2.3 What it must not break

| # | Must keep working | Guarded by |
|---|---|---|
| N1 | Review → Revise → Create: a typed correction redrafts, Create runs `gh issue create` with title, body via stdin and labels | new `review, revise and create still work` (no tests exist for voice-issue today); pins the argv `gh issue create --title … --body-file - --label …` |
| N2 | Labels are only ones the repository has (`parseDraft` filters) | new `unknown labels are dropped`; pins `parseDraft` |
| N3 | A reload mid-flow resets to idle, except `review` and `done` (`register.tsx:470`), and now also `refining`, whose state lives in the atom: it is kept with the transcript and answers, minus any answer recording that was in progress; state stored by 0.3.0 is declined, not misread | new `reload keeps the questions and drops a live answer recording`; atom shape bumped to `session-3` |
| N4 | One recording at a time; the recorder is stopped by its own WAV path and the resident transcriber is reused for spoken answers (`register.tsx:278`, `ensureWorker`) | `typed, skipped and spoken answers` asserts one `pkill -INT -f <answer wav>` and one worker spawn across note and answer |
| N5 | `/voice-issue setup` and the AbovePrompt band (Speak / Stop / Review) | new `band shows the right button per phase`, including the new questions phase (`🎙 Answer questions`) |
| N6 | The headings `rubato` and `change-design` read (*What the change does*, *How we'll know it works*, *What it must not break*) stay word for word | `draft prompt keeps the downstream headings` (S4 row) |
| N7 | Revise in review keeps what came from the answers (today `draft()` sends only the transcript and the current draft, `register.tsx:299-305`, under a "never invent" rule) | new `revise keeps the answers`: the revise call's prompt contains every answered Q/A pair |

### 2.4 How we'll debug it at 3 am

A local mod: no alerting. The person is the one who notices, so every failure says what happened in
the pane and leaves a line in the debug log (`$.ui.log`, seen with `claude --debug`).

| # | When this fails | How we find out | What localises it | What it tells us · first action |
|---|---|---|---|---|
| O1 | The questions call fails, times out or returns junk | Pane: "Couldn't get follow-up questions (<reason>); drafted from the note." | `voice-issue: follow-up questions unavailable: <reason or first 200 chars>` | Model or prompt problem, not the recorder · check `draftModel` and the reply; the issue is still created from the note |
| O2 | A spoken answer fails to record or transcribe | Pane, under the question: the error with the setup hint; the answers so far stay (not routed through `fail()`) | `voice-issue: spoken answer failed: <message>` | Same causes as a failed note (recorder, Whisper) · type the answer, or run `/voice-issue setup` |
| O3 | Start work's submit is dropped (`prompt.submit` → `{ drop }`: a hook, a standing Stop, a host limit) | Toast "Couldn't start work: <reason>"; the pane stays on the created issue | `voice-issue: start work dropped for <url>: <reason>` | Which hook or limit refused it · clear it and press Start work again, or copy the URL still shown |

## 3. Where it changes

- `voice-issue` — `plugins/voice-issue/hooks/register.tsx`: `QUESTIONS` system prompt and `ask()`; `refining` and `asking` phases with the question pane; spoken answers through the existing recorder and worker; `SYSTEM` gains the three sections; draft prompt and issue body carry the Q/A; Start work button; `parseQuestions`.
- `voice-issue` — `plugins/voice-issue/types/index.d.ts`: phases `asking` and `refining`; `Question = { section, text, answer: string | null }`; `Session.questions`, `Session.at`, `Session.issueNumber`.
- `voice-issue` — `plugins/voice-issue/tests/register.test.tsx`: new.
- `voice-issue` — `plugins/voice-issue/README.md`, `.claude-plugin/plugin.json` (0.3.0 → 0.4.0), `.claude-plugin/marketplace.json` (same version), root `README.md` row.
- `tools/validate.sh` and `.github/workflows/validate.yml`: run `claude plugin test` for every plugin with a `tests/` folder, so the N-guards run on every PR (today no mod test runs in CI).

```mermaid
sequenceDiagram
  actor P as Person
  participant M as voice-issue
  participant W as Whisper (local)
  participant C as Claude (draftModel)
  participant G as gh
  P->>M: Stop
  M->>W: note.wav
  W-->>M: transcript
  M->>C: QUESTIONS(transcript)
  C-->>M: up to 5 questions (or none / failure → draft)
  loop each question
    P->>M: type · speak (→ W) · skip · draft now
  end
  M->>C: SYSTEM(transcript + answers)
  C-->>M: title, body, labels
  P->>M: Revise* · Create
  M->>G: gh issue create
  P->>M: Start work
  M->>P: prompt.submit(issue prompt)
```

## 4. Caveats triage

- Contract compatibility: the issue body is read by `rubato` §4, `change-design` §1 and `feature-design` Stage 0 (opened each). Change is additive: three new sections, existing headings unchanged → N6.
- Idempotency: Create and Start work act once: Create already moves to `creating`; Start work sets a `starting` flag and resets only after the prompt is accepted, so a double press submits once and a drop loses nothing (both asserted in the S6 tests).
- Concurrency: the note recorder and an answer recorder share the single `recording` slot → N4. While an answer records, the pane offers only Stop answer (S3); every path out of an answer recording clears the slot, so a later `start()` is never silently ignored. Temp cleanup removes the WAV's own folder (`dirname`), not a `note.wav` match (`register.tsx:288`).
- Observability: O1–O3; `$.ui.log` lines are new, each asserted in its test.
- Cost: one extra `draftModel` call per note (effort low, ≤ 1000 output tokens), and a draft prompt longer by the answers. No call on Revise.
- Testability: the harness fakes `process.run`, `process.spawn`, `model.complete`, `prompt.submit` (checked in the mod type definitions), so every S/N item is a mod test.
- AI · Resilience: questions call has a 60 s timeout and falls back to drafting (S7); drafting keeps its 120 s timeout and error phase.
- AI · Data handling: answers go to the same Claude model as the transcript already does; audio still never leaves the machine.
- n/a: Boundaries, Schema change and rollback, Authorisation and tenancy, AI · Cost and quotas, AI · Model lifecycle — one local mod with no store or server, `gh` runs as the user as today, models are aliases (`haiku`/`sonnet`/`opus`).

## 5. Tasks

- [x] **T1** — test world and guards for today's flow · serves N1, N2, N5
  - Test: `review, revise and create still work`, `unknown labels are dropped`, `band shows the right button per phase` — pass today; pin the create argv, label filtering and the band. Fakes: `process.spawn` (recorder runs until `pkill -INT`; worker prints `ready`), `process.run` (`gh repo view`, `gh label list`, the CLIENT reply `{"text": …}`, `gh issue create` → url), `model.complete` (queued replies).
  - Files: `plugins/voice-issue/tests/register.test.tsx`
- [x] **T2** — run mod tests in CI · serves N1–N6
  - Check: `tools/validate.sh --fast` runs `claude plugin test` for `plugins/*/tests` and reports `issue-picker` and `voice-issue`; same step in `validate.yml`. CI pins `@anthropic-ai/claude-code@2.1.307` (`validate.yml:46`) and `plugin test` was confirmed only on 2.1.333: check the pinned version has it, or raise the pin.
  - Files: `tools/validate.sh`, `.github/workflows/validate.yml`
- [x] **T3** — ask questions before drafting · serves S1, S2, S7, AC1, AC2, O1, N3
  - Test first: `asks follow-up questions before drafting`, `questions prompt asks about the planning gaps`, `no questions goes straight to the draft`, `questions failure falls back to the draft`, `reload keeps the questions and drops a live answer recording` — fail today: Stop goes straight to `drafting` and there is no `QUESTIONS` prompt.
  - Files: `register.tsx` (`QUESTIONS`, `ask()`, `parseQuestions`, phases), `types/index.d.ts` (shape `session-3`)
- [x] **T4** — answer, skip, speak, draft now · serves S3, N4, O2
  - Test first: `typed, skipped and spoken answers`, `spoken answer failure keeps the answers` — fail today: no refining pane. Fixture that makes it fail on purpose: the second recorder spawn is the answer's, so a test that only typed answers could not pass N4's single-worker assertion by accident; the failure test's worker replies `{"error": …}` only for the answer WAV.
  - Files: `register.tsx` (refining pane, `start`/`stop` with a target: note or answer; answer failures stay in `refining`; cleanup by `dirname`)
- [x] **T5** — draft with answers, new sections, Q/A in the issue · serves S4, S5, N6, N7, AC3, AC4
  - Test first: `draft prompt keeps the downstream headings`, `created issue carries the answers`, `revise keeps the answers` — fail today: `SYSTEM` lacks Who is affected, Out of scope, Definition of done; body and revise prompt have no Q/A.
  - Files: `register.tsx` (`SYSTEM`, `draft()` reads the Q/A from the session on every call, `create()`)
- [x] **T6** — Start work · serves S6, O3
  - Test first: `Start work submits the issue prompt`, `Start work dropped keeps the issue` — fail today: no `start` button in `done`.
  - Files: `register.tsx` (`startWork()` awaits `prompt.submit`, resets only on `{ text }`; `starting` flag; done pane)
- [x] **T7** — docs and version · serves S1–S6 (users learn the flow)
  - Check: `tools/validate.sh --fast` passes (version bump, both READMEs).
  - Files: `plugins/voice-issue/README.md`, `plugin.json`, `marketplace.json`, `README.md`

## 6. Verification

```
claude plugin test plugins/voice-issue
claude plugin test plugins/issue-picker
tools/validate.sh --fast
```

- Manual: in this repo, `/voice-issue`, say "the band button should be bigger", stop. Expect 3–5
  questions including acceptance criteria and definition of done; answer one by typing, one by
  speaking, skip one, Draft now. The draft shows all seven planning headings, the skipped one marked
  "Not covered". Create, then Start work: the session reads the issue and `/start-change` proposes a
  track and copies the acceptance criteria as AC1… without edits. Close the test issue.

## 7. Decisions

- **D1** — Questions before the draft, one at a time · because the issue's AC1 asks for questions "instead of producing the issue immediately", and one at a time works with a spoken answer · rejected: draft first, then questions for "Not covered" sections.
- **D2** — Keep the heading "How we'll know it works" for the acceptance criteria instead of renaming it "Acceptance criteria" · because `rubato` matches Rubato's issue headings word for word and `change-design` already reads the criteria from it · rejected: an "Acceptance criteria" heading (breaks N6).
- **D3** — Start work submits the `issue-picker` prompt wording in this session, naming no skill · because it works with or without `feature-workflow`/`rubato` installed, and their descriptions trigger on "make a plan" · rejected: a hard-coded `/start-change` (fails when the plugin is absent); a tmux window (issue-picker already does that).
- **D5** — Raise the CI pin to Claude Code 2.1.333, the version the tests were written on (asked for by the approver, 2026-12-01) · because 2.1.307 may lack `claude plugin test` · consequence: 2.1.333's `validate --strict` type-checks test files, so `issue-picker`'s existing test fakes were retyped (0.1.1) · rejected: keeping 2.1.307 and checking whether it has the subcommand.
- **D4** — No feature-workflow profile in this repo yet: defaults used (`features/`, `features/README.md`, `feature/<N>-<slug>`, core + AI packs) · because one small change does not justify the profile setup · rejected: writing the profile first.

## Review outcome

design-reviewer, 2026-12-01, first pass: 2 blockers, 1 should-fix. All three fixed in this version; none accepted.

**Spec check**
- Does: ok — AC1–AC4 map onto S1–S6; downstream headings verified against change-design §1, feature-design Stage 0 and rubato §4; keeping "How we'll know it works" (D2) is right.
- We'll know it works: ok for S1–S7.
- Must not break: Revise after refinement was missing (→ N7); reload during `refining` threw away atom-only state (→ N3 now keeps it).
- Debug at 3 am: O3 modelled a failure `prompt.submit` does not have; O2 contradicted the reused `stop()` path; only O1 had a test (→ O2, O3 rewritten, each now has a test).

**Track check**
Small holds: no migration or schema (atom shape bump is local), the issue-body contract is additive with the three headings unchanged (N6), no new consumer, job, boundary, deployable, dependency or auth change. Open item carried into T2: CI's pinned Claude Code (2.1.307) must have `claude plugin test`.

**Fixed**
1. [Blocker] Start work failure → S6, O3, T6: await the submit, keep `done` on drop, `starting` flag, test `Start work dropped keeps the issue`.
2. [Blocker] Spoken-answer lifecycle → S3, O2, T4, §4: only Stop answer while recording, failures stay in `refining`, cleanup by folder, test `spoken answer failure keeps the answers`.
3. [Should-fix] Revise drops answers → S4, N7, T5: `draft()` reads the Q/A on every call, test `revise keeps the answers`.
