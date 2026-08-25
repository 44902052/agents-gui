export type AssistantMode = 'agent';

export interface AssistantAgentModeRef {
  id: string;
  label: string;
  instruction: string;
}

export type AssistantActionId =
  'freeform' | 'explainSelection' | 'reviewFile' | 'generateTests' | 'refactorSelection';

export interface AssistantProviderRef {
  id: string;
  name: string;
}

export interface AssistantContextOptions {
  includeWorkspace: boolean;
  includeCurrentFile: boolean;
  includeSelection: boolean;
  includeDiagnostics: boolean;
}

export interface AssistantWorkspaceContext {
  name: string;
  rootPath: string;
  activeFolderName?: string;
  activeFolderRootPath?: string;
  folders?: AssistantWorkspaceFolderContext[];
}

export interface AssistantWorkspaceFolderContext {
  name: string;
  rootPath: string;
  active?: boolean;
}

export interface AssistantFileContext {
  relativePath: string;
  languageId: string;
  lineCount: number;
  text?: string;
  truncated: boolean;
}

export interface AssistantSelectionContext {
  text: string;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

export interface AssistantDiagnosticContext {
  severity: 'Error' | 'Warning' | 'Information' | 'Hint';
  message: string;
  relativePath: string;
  line: number;
}

export interface AssistantContextSnapshot {
  workspace?: AssistantWorkspaceContext;
  activeFile?: AssistantFileContext;
  selection?: AssistantSelectionContext;
  diagnostics: AssistantDiagnosticContext[];
}

export interface AssistantImageAttachment {
  kind: 'image';
  name: string;
  mimeType: string;
  size: number;
  path: string;
}

export interface AssistantImageAttachmentInput {
  kind: 'image';
  name: string;
  mimeType: string;
  size: number;
  dataUrl: string;
}

export interface AssistantFileAttachment {
  kind: 'file' | 'directory';
  name: string;
  path: string;
  size?: number;
  // For directories: list of contained files
  files?: string[];
}

export interface AssistantFileAttachmentInput {
  kind: 'file' | 'directory';
  name: string;
  path: string;
  size?: number;
  files?: string[];
}

export interface AssistantConversationHistoryMessage {
  role: 'user' | 'assistant';
  text: string;
}

export type AssistantAttachment = AssistantImageAttachment | AssistantFileAttachment;
export type AssistantAttachmentInput = AssistantImageAttachmentInput | AssistantFileAttachmentInput;

export interface AssistantPromptRequest {
  provider: AssistantProviderRef;
  mode: AssistantMode;
  agentMode: AssistantAgentModeRef;
  action: AssistantActionId;
  message: string;
  attachments?: AssistantAttachment[];
  conversationHistory?: AssistantConversationHistoryMessage[];
  context: AssistantContextSnapshot;
  locale?: string;
}

export interface AssistantWebviewRequest {
  cliId?: string;
  providerId?: string;
  threadId?: string;
  text?: string;
  mode?: AssistantMode;
  agentMode?: string | string[];
  workflowMode?: string;
  action?: AssistantActionId;
  attachments?: AssistantAttachmentInput[];
  conversationHistory?: AssistantConversationHistoryMessage[];
  contextOptions?: Partial<AssistantContextOptions>;
}

export interface AssistantContextSummary {
  workspace?: string;
  workspacePath?: string;
  workspaceFolders?: AssistantWorkspaceFolderContext[];
  workspaceBranch?: string;
  activeFile?: string;
  selection?: string;
  diagnostics: number;
  tokenUsage?: AssistantTokenUsage;
  contextWindowTokens?: number;
}

export interface AssistantMcpServerStatus {
  name: string;
  status: string;
  error?: string;
}

export type AssistantTokenPrecision = 'exact' | 'estimated' | 'unavailable';

export type AssistantTokenScope = 'attached-context' | 'session-context';

export interface AssistantTokenUsage {
  precision: AssistantTokenPrecision;
  /** Omitted by older providers that did not report a usage scope. */
  scope?: AssistantTokenScope;
  tokens?: number;
  tokenizer?: string;
  reason?: string;
}
