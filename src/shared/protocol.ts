// Messages between the Hermes plugin, the native host and the extension.
//
//   plugin ──(unix socket, newline-delimited JSON)── native host ──(native messaging)── extension
//
// The host is a relay. It tags each socket client with a client id (cid) and wraps its messages
// in an envelope for the extension. The extension answers through the same envelope. The host also
// writes the audit log.

export const PROTOCOL_VERSION = 1;
export const NATIVE_HOST_NAME = 'dev.pairtab.host';
export const EXTENSION_ID = 'hjibnamchomcbjgbfgpbfniamfpdlgjn';

/** Chrome refuses native messages from the host bigger than 1 MB. Bigger ones are sent in chunks. */
export const HOST_TO_EXTENSION_MAX = 1024 * 1024;

export type GroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
export const SESSION_COLORS: GroupColor[] = ['purple', 'blue', 'green', 'orange', 'cyan', 'pink', 'yellow', 'red'];

export interface ClientInfo {
  name: string;
  kind: 'plugin' | 'test' | 'other';
  version: string;
  pid?: number;
  agent?: string;
}

export interface SessionSpec {
  /** Stable key for one agent conversation. */
  id: string;
  /** Short label (the agent's name), used as the tab group title. */
  name: string;
  color?: GroupColor;
  /** Adopt a free grey group whose title is this name (a group left by an earlier session). */
  resume?: boolean;
  /** Keep the session (and its group colored) when the last client disconnects. */
  persistent?: boolean;
  /** Where the first tab goes: the last focused window (default) or a new window. */
  placement?: 'window' | 'tab';
  /** Close the session's tabs when it ends. */
  closeTabsOnEnd?: boolean;
  /** A side panel conversation: it sees the tab its panel is on, and takes over no other tabs. */
  conversation?: string;
}

export interface CallContext {
  /** One user request. Chrome is brought forward once per task. */
  task?: string;
  /** False for cron and one-shot runs: nothing that needs the owner is done. */
  attended?: boolean;
  /** Plain-language label of what the agent is doing, shown in the side panel. */
  step?: string;
  /** What a turn started outside the panel was asked, shown there "from Hermes". */
  instruction?: string;
}

// ── side panel chat (plugin adapter <-> extension, relayed by the host) ──

export type ChatFromAgent =
  /** Added by the host once the adapter has proved it holds the chat key. */
  | { type: 'chat_agent'; agent: string }
  /** The profile's `approvals.mode`: anything but `manual` lets some commands run without a card. */
  | { type: 'chat_mode'; approvals: string }
  | { type: 'chat_reply'; conversation: string; text: string }
  | { type: 'chat_state'; conversation: string; state: 'working' | 'idle' | 'error' | 'stopped'; detail?: string }
  | { type: 'chat_ack'; id: string; how: 'started' | 'after_step' | 'answer' }
  /** `cut` counts the characters left off a command too long to send whole. */
  | { type: 'chat_request'; conversation: string; id: string; kind: 'command'; command: string; why: string; allow: boolean; cut?: number }
  /** `outcome` says what became of a command request: only this records it as allowed. */
  | { type: 'chat_request_done'; id: string; outcome?: 'allowed' | 'denied' | 'expired' };

/** The tab of the panel a message was typed in. No page text: the host name only. */
export interface TabContext { shared: boolean; id?: number; host?: string; why?: string }

export type ChatToAgent =
  | { type: 'chat_send'; id: string; conversation: string; text: string; tab?: TabContext }
  | { type: 'chat_stop'; conversation: string }
  | { type: 'chat_answer'; id: string; choice: 'once' | 'deny' }
  | { type: 'chat_refused'; error: string };

export interface BrowserInfo {
  extensionVersion: string;
  protocolVersion: number;
}

export interface HostInfo {
  pid: number;
  /** macOS and Linux: the host's Unix socket. */
  socket?: string;
  /** Windows: its port on 127.0.0.1, where both sides prove they hold ipc.key. */
  port?: number;
  startedAt: number;
  hostVersion: string;
  /** Set by the test harness through the host's environment; enables the _debug tool. */
  testMode?: boolean;
  browser?: BrowserInfo;
}

// ── socket messages (plugin <-> host) ──

export type ClientToHost =
  | { type: 'hello'; id: number; client: ClientInfo; session: SessionSpec }
  | { type: 'call'; id: number; tool: string; args: Record<string, unknown>; ctx?: CallContext }
  | { type: 'info'; id: number }
  /** The agent gave up on its running call (interrupted). No reply. */
  | { type: 'cancel'; id: number };

export type HostToClient =
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'error'; id: number; error: string; code?: string }
  | { type: 'hello'; id: number; browser: BrowserInfo; session: { id: string; name: string; color?: string } }
  | { type: 'info'; id: number; info: HostInfo };

export interface TextContent { type: 'text'; text: string }
export interface ImageContent { type: 'image'; data: string; mimeType: string }
export type Content = TextContent | ImageContent;

export interface ToolResult {
  content: Content[];
  isError?: boolean;
  structured?: unknown;
}

// ── native messaging envelope (host <-> extension) ──

export type HostToExtension =
  | { t: 'host'; info: HostInfo }
  | { t: 'open'; cid: number; msg: ClientToHost }
  | { t: 'msg'; cid: number; msg: ClientToHost }
  | { t: 'close'; cid: number }
  | { t: 'chat'; cid: number; msg: ChatFromAgent }
  | { t: 'chunk'; id: string; i: number; n: number; d: string }
  | { t: 'audit_failed'; reason: string };

export interface AuditEntry {
  agent: string;
  /** "owner" for what the owner did (Stop, Resume, settings); those lines have no class. */
  actor?: 'owner';
  session?: string;
  site?: string;
  action: string;
  /** Short label of what an approval was about. */
  label?: string;
  class?: 0 | 1 | 2 | 3;
  result: string;
  approval?: string;
  textLength?: number;
  raised?: boolean;
}

export type ExtensionToHost =
  | { t: 'msg'; cid: number; msg: HostToClient | ChatToAgent }
  | { t: 'info'; browser: BrowserInfo }
  | { t: 'audit'; entry: AuditEntry };
