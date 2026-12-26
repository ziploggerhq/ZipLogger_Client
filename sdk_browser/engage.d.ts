import type { ZipLoggerBrowser } from './index.js'

export type EngageKind = 'message' | 'announcement' | 'tour' | 'checklist' | 'survey' | 'nps'

export interface EngageOptions {
  /** HMAC-SHA256 of the user id with the workspace's identity secret, in hex, made by your server. Needed when the workspace only accepts signed users. */
  userHash?: string
  /** Attributes of the visitor that audiences can use. The properties given to `identify()` are added to them. */
  traits?: Record<string, unknown>
  /** The company or team the visitor belongs to. */
  accountId?: string
  /** HMAC-SHA256(identity secret, `${accountId}\n${userId}`) in hex, made by your server. Needed when user ids must be signed. */
  accountHash?: string
  accountTraits?: Record<string, unknown>
  /** Compared by "app version" conditions. Default: the client's `release`. */
  appVersion?: string
  /** Your router's navigation, for links and tour steps inside the site: `navigate={(path) => router.push(path)}`. Default: an ordinary page load. */
  navigate?: (path: string) => void
  /** Texts of buttons and forms, in your visitors' language. See ENGAGE_LABELS for all of them. */
  labels?: Partial<Record<keyof typeof ENGAGE_LABELS, string>>
  /** Where your site serves ziplogger-sw.js. Default "/ziplogger-sw.js". */
  serviceWorker?: string
  serviceWorkerScope?: string
  /** False: the element picker and previews of the ZipLogger dashboard never run on this site. Default true. */
  preview?: boolean
  /** ZipLogger's address. Default: the client's endpoint. */
  endpoint?: string
}

export interface EngageUser {
  userHash?: string
  traits?: Record<string, unknown>
  accountId?: string
  /** HMAC-SHA256(identity secret, `${accountId}\n${userId}`) in hex, made by your server. Needed when user ids must be signed. */
  accountHash?: string
  accountTraits?: Record<string, unknown>
}

export interface FeedbackInput {
  type?: 'feature' | 'bug' | 'general'
  message: string
  email?: string
  /** At most 3 files of 5 MB: PNG, JPEG, WebP, PDF or plain text. */
  files?: File[]
  metadata?: Record<string, unknown>
}

export type PushPermissionResult = {
  status: 'subscribed' | 'denied' | 'dismissed' | 'unsupported' | 'needs_click' | 'not_configured' | 'failed'
  error?: string
}

export interface EngageProgress { finished: number; total: number; percent: number; complete: boolean }

export interface EngageEventDetail { id?: string; kind?: EngageKind; target?: string; step?: number; taskId?: string; [key: string]: unknown }

export interface EngageClient {
  messaging: {
    /** Shows it now, however often it was shown before. Resolves to whether it appeared. */
    show(id?: string): Promise<boolean>
    /** Ids of the messages this visitor can get at the moment. */
    list(): string[]
  }
  tours: {
    start(id?: string): Promise<boolean>
    restart(): Promise<boolean>
    next(): void
    previous(): void
    stop(): void
    isActive(): boolean
  }
  onboarding: {
    show(id?: string): Promise<boolean>
    hide(): void
    /** For tasks that are completed by hand, by a page or by their button. False when there is no such open task. */
    completeTask(taskId: string, checklistId?: string): boolean
    progress(id?: string): EngageProgress
  }
  surveys: { show(id?: string): Promise<boolean> }
  nps: { show(id?: string): Promise<boolean> }
  feedback: {
    open(preset?: { type?: FeedbackInput['type']; message?: string; metadata?: Record<string, unknown> }): Promise<boolean>
    /** Sends feedback from a form of your own. */
    submit(feedback: FeedbackInput): Promise<{ ok: boolean; id?: string; message?: string }>
  }
  /** The two-way chat. Does nothing, and answers false, while it is switched off in ZipLogger → Engage → Settings. */
  chat: {
    /** `message` is put in the box for the visitor to send. */
    open(preset?: { message?: string }): Promise<boolean>
    close(): void
    isOpen(): boolean
    /** Answers of your team that this visitor has not seen. */
    unread(): number
  }
  announcements: { open(): Promise<boolean>; unread(): number }
  changelog: { open(): Promise<boolean>; unread(): number }
  push: {
    /** Call it from a click: it never asks for permission by itself, and answers `needs_click` when there was none. */
    requestPermission(): Promise<PushPermissionResult>
    unsubscribe(): Promise<{ status: 'unsubscribed' | 'unsupported' }>
    status(): Promise<'subscribed' | 'not_subscribed' | 'denied' | 'unsupported'>
  }
  /** What your site knows about the visitor besides the id, which `identify()` sets. */
  setUser(user: EngageUser): void
  /** Ask ZipLogger again now instead of at the next page or in a few minutes. */
  refresh(): void
  /** Nothing appears by itself until `resume()`. */
  pause(): void
  resume(): void
  /** `ready`, `impression`, `click`, `dismiss`, `start`, `step`, `complete`, `abandon`, `task_complete`, `response`, `feedback`, `chat_sent`, `chat_message` (your team answered), `push`, `closed`, `error`, or `*` for all. Returns a function that stops listening. */
  on(type: string, listener: (detail: EngageEventDetail, type: string) => void): () => void
  /** Removes everything from the page and stops. */
  close(): void
}

/** The English texts, to translate from. */
export declare const ENGAGE_LABELS: {
  close: string; message: string; survey: string; tour: string; next: string; back: string; done: string; submit: string; send: string; start: string
  skipTour: string; required: string; invalid: string; yes: string; no: string; choose: string; thanks: string
  npsQuestion: string; npsLow: string; npsHigh: string; npsReason: string
  optional: string; markDone: string; minimize: string; hideChecklist: string
  feedback: string; feedbackTitle: string; feedbackPrompt: string; feedbackType: string; feedbackFeature: string; feedbackBug: string
  feedbackGeneral: string; feedbackThanks: string; email: string; attach: string; screenshot: string; remove: string
  tooManyFiles: string; fileTooLarge: string; tryAgain: string; retry: string
  announcements: string; changelog: string; noNews: string; noPosts: string; unread: string; removeItem: string; loading: string; more: string; allPosts: string
  chat: string; conversation: string; conversations: string; newConversation: string; writeMessage: string; you: string; team: string; older: string; notSent: string; chatEmail: string
  pick: string
}

/** Adds Engage to a client. Safe to call more than once, and on the server, where it does nothing. */
export declare function attachEngage(client: ZipLoggerBrowser, options?: EngageOptions): EngageClient
