export type Phase =
  | 'idle'
  | 'setup'
  | 'recording'
  | 'transcribing'
  | 'asking'
  | 'refining'
  | 'drafting'
  | 'review'
  | 'creating'
  | 'done'
  | 'error'

export type Draft = { title: string; body: string; labels: string[] }

// The planning section a follow-up question fills.
export type Section = 'acceptance' | 'done' | 'must-not-break' | 'out-of-scope' | 'affected'

// answer: what the person said or typed, null while unanswered. isSkipped: they pressed Skip.
export type Question = { section: Section; text: string; answer: string | null; isSkipped: boolean }

export type Session = {
  phase: Phase
  repo: string | null
  transcript: string
  // The follow-up questions and the one shown (at); empty when none were asked.
  questions: Question[]
  at: number
  // A spoken answer under way, and the last one's failure, shown under the question.
  answering: 'recording' | 'transcribing' | null
  answerError: string | null
  // One line about the draft, e.g. that the questions step failed and it drafted from the note.
  notice: string | null
  draft: Draft | null
  url: string | null
  error: string | null
  setupLog: string[]
  isSetupDone: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'voice-issue': { session: Shaped<Session> }
  }
}
