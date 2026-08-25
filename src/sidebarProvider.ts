import { randomUUID } from 'node:crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AssistantActionId,
  AssistantContextOptions,
  AssistantContextSummary,
  AssistantFileAttachmentInput,
  AssistantMode,
  AssistantWebviewRequest,
} from './assistantTypes';
import { ImageAttachmentStore } from './attachmentStore';
import { actionRequiresActiveFile, actionRequiresSelection } from './actionGuards';
import {
  AgentCapabilityRegistry,
  AgentCapabilityResolutionError,
  resolveAgentCapabilityPolicy,
  resolveAgentTaskIntent,
} from './agentCapabilities';
import type { AgentProfileStatusOptions, AgentRuntime } from './agentRuntime';
import { createCliAgentCapabilityRegistry } from './cliAgentCapabilities';
import {
  CLI_PROFILES,
  getCliAgentMode,
  getCliProfile,
  resolveContextWindowTokens,
  type CliProfile,
} from './cliProfiles';
import { CliSetupController, toCliSetupProfile } from './cliSetup';
import { AssistantContextCollector } from './contextCollector';
import { McpManager } from './mcpManager';
import { buildAssistantPrompt } from './promptBuilder';
import { countContextTokens } from './tokenCounter';
import { AgentSessionController } from './agentSessionController';
import { ThreadEventAdapter } from './threadEventAdapter';
import {
  resolveRuntimeLocale,
  runtimeActionLabel,
  runtimeDefaultActionText,
  runtimeT,
} from './localization';
import { getProviderExtensionBridge } from './providerExtensions';
import { SettingsManager } from './settingsManager';
import { SerializedRequestQueue } from './serializedRequestQueue';
import type {
  HostToWebviewMessage,
  SetupCliProfile,
  WebviewToHostMessage,
} from './webviewProtocol';
import { providerIconPaths, renderWebviewHtml, webviewAssetPaths } from './webviewHtmlRenderer';
import {
  AGENT_MODE_STATE_KEY,
  CLAUDE_TERMINAL_BANNER_STATE_KEY,
  CONTEXT_OPTIONS_STATE_KEY,
  LAST_PROVIDER_STATE_KEY,
  TASK_BOARD_DISMISSED_STATE_KEY,
} from './syncedState';

interface SidebarProviderOptions {
  attachmentStore?: ImageAttachmentStore;
  contextCollector?: AssistantContextCollector;
  extensionMode?: vscode.ExtensionMode;
  agentCapabilityRegistry?: AgentCapabilityRegistry;
  state?: vscode.Memento;
  storageUri?: vscode.Uri;
}

interface ProviderClientTerminalState {
  terminal: vscode.Terminal;
  started: boolean;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'agents-gui.sidebar';

  private view?: vscode.WebviewView;
  private pendingRequests: AssistantWebviewRequest[] = [];
  private disposables: vscode.Disposable[] = [];
  private readonly requestQueue = new SerializedRequestQueue();
  private providerClientTerminals = new Map<string, ProviderClientTerminalState>();
  private latestContextRequestByCli = new Map<string, string>();
  private profilesById = new Map<string, CliProfile>();
  private webviewAssetVersion = Date.now();
  private webviewReloadTimer?: ReturnType<typeof setTimeout>;
  private codexRendererDisabledForSession = false;
  private readonly locale = resolveRuntimeLocale(vscode.env.language);
  private readonly contextCollector: AssistantContextCollector;
  private readonly extensionMode: vscode.ExtensionMode;
  private readonly attachmentStore: ImageAttachmentStore;
  private readonly agentCapabilityRegistry: AgentCapabilityRegistry;
  private readonly cliSetup: CliSetupController;
  private readonly mcpManager: McpManager;
  private readonly sessionController: AgentSessionController;
  private readonly settingsManager: SettingsManager;
  private readonly threadEventAdapter = new ThreadEventAdapter();
  private readonly state?: vscode.Memento;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly agentRuntime: AgentRuntime,
    options: SidebarProviderOptions = {}
  ) {
    this.settingsManager = new SettingsManager(options.state);
    this.agentCapabilityRegistry =
      options.agentCapabilityRegistry ?? createCliAgentCapabilityRegistry(CLI_PROFILES);
    this.state = options.state;
    this.cliSetup = new CliSetupController(
      this.locale,
      (cliId) => this.profilesById.get(cliId) ?? getCliProfile(cliId)
    );
    this.mcpManager = new McpManager();
    this.contextCollector = options.contextCollector ?? new AssistantContextCollector();
    this.extensionMode = options.extensionMode ?? vscode.ExtensionMode.Production;
    this.attachmentStore =
      options.attachmentStore ??
      new ImageAttachmentStore({
        storageUri: options.storageUri ?? vscode.Uri.joinPath(this.extensionUri, '.agents-gui'),
      });
    this.sessionController = new AgentSessionController({
      agentRuntime: this.agentRuntime,
      locale: this.locale,
      postToWebview: (message) => {
        void this.postToWebview(message);
      },
    });
    this.disposables.push(
      vscode.window.onDidCloseTerminal((terminal) => {
        for (const [providerId, entry] of this.providerClientTerminals) {
          if (entry.terminal === terminal) {
            this.providerClientTerminals.delete(providerId);
          }
        }
      })
    );
    this.registerDevelopmentWebviewWatcher();
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);
    void this.sendHomeAgentSettings();
    void this.sendCommitMessageSettings();
    void this.flushPendingRequests();

    webviewView.webview.onDidReceiveMessage(async (message: WebviewToHostMessage) => {
      switch (message.command) {
        case 'send':
        case 'quickAction':
          await this.handleAssistantRequest(message);
          break;
        case 'openSettings':
          await this.openProviderSettings(message.section);
          break;
        case 'saveHomeAgentSettings':
          await this.saveSettingsWithResult('agents', () =>
            this.saveHomeAgentSettings(message.settings)
          );
          break;
        case 'saveCommitMessageSettings':
          await this.saveSettingsWithResult('commitMessage', () =>
            this.saveCommitMessageSettings(message.settings)
          );
          break;
        case 'loadMcpServers':
          await this.handleLoadMcpServers(message);
          break;
        case 'saveMcpServer':
          await this.handleSaveMcpServer(message);
          break;
        case 'deleteMcpServer':
          await this.handleDeleteMcpServer(message);
          break;
        case 'toggleMcpServer':
          await this.handleToggleMcpServer(message);
          break;
        case 'stop':
          this.handleStop(this.settingsManager.resolveCliId(message));
          break;
        case 'checkProfiles':
          await this.sendProfiles({ force: Boolean(message.force) });
          break;
        case 'refreshContext':
          {
            const requestId = typeof message.requestId === 'string' ? message.requestId.trim() : '';
            const cliId = this.settingsManager.resolveCliId(message);
            if (!requestId || !cliId) {
              break;
            }
            this.latestContextRequestByCli.set(cliId, requestId);
            await this.sendContextSummary(message.contextOptions ?? {}, cliId, requestId);
          }
          break;
        case 'openFilePalette':
          await vscode.commands.executeCommand('workbench.action.quickOpen');
          break;
        case 'openProviderExtension':
          await this.openProviderExtension(this.settingsManager.resolveCliId(message));
          break;
        case 'runCliAuthAction':
          await this.cliSetup.runCliAuthAction(
            this.settingsManager.resolveCliId(message),
            message.action
          );
          break;
        case 'copyInstallCommand':
          await this.cliSetup.copyInstallCommand(message.installCommand);
          break;
        case 'installCli':
          await this.cliSetup.installCli(message.cliId);
          break;
        case 'copyMessageText':
          await this.copyMessageText(message.text);
          break;
        case 'saveSelectionState':
          await this.saveSelectionState(message);
          break;
        case 'codexRendererReady':
          await this.replayBufferedThreadEvents();
          break;
        case 'disableCodexRenderer':
          await this.disableCodexRenderer();
          break;
        case 'reloadWindow':
          await vscode.commands.executeCommand('agents-gui.reloadWindow');
          break;
      }
    });

    webviewView.onDidDispose(() => {
      this.dispose();
    });
  }

  async runEditorAction(action: AssistantActionId): Promise<void> {
    const cliId = this.settingsManager.getDefaultCliId();
    const request: AssistantWebviewRequest = {
      cliId,
      action,
      mode: 'agent',
      text: runtimeDefaultActionText(this.locale, action),
      threadId: `${cliId}-editor-${randomUUID()}`,
      contextOptions: {
        includeWorkspace: true,
        includeCurrentFile: true,
        includeSelection: true,
        includeDiagnostics: true,
      },
    };

    this.pendingRequests.push(request);
    await vscode.commands.executeCommand('agents-gui.sidebar.focus');

    if (this.view) {
      await this.flushPendingRequests();
    }
  }

  async switchProvider(providerId: string): Promise<void> {
    const profile = getCliProfile(providerId);
    if (!profile) {
      return;
    }

    if (!this.profilesById.has(providerId)) {
      await this.sendProfiles();
    }

    const knownProfile = this.profilesById.get(providerId);
    if (knownProfile && !knownProfile.installed) {
      vscode.window.showWarningMessage(`${knownProfile.name} is not installed.`);
      return;
    }

    await this.state?.update(LAST_PROVIDER_STATE_KEY, providerId);
    await vscode.commands.executeCommand('setContext', 'agents-gui.activeProvider', providerId);

    if (this.view) {
      this.view.show(true);
      await this.postSwitchProviderMessage(providerId);
      return;
    }

    await vscode.commands.executeCommand('agents-gui.sidebar.focus');
    await this.postSwitchProviderMessage(providerId);
  }

  async refreshProviders(): Promise<void> {
    await this.postToWebview({ command: 'refreshStarted' });
    await this.sendProfiles({ force: true });
    await this.sendHomeAgentSettings();
    await this.sendCommitMessageSettings();
  }

  async openProviderSettings(section = 'agents'): Promise<void> {
    await vscode.commands.executeCommand('agents-gui.sidebar.focus');
    this.view?.show(true);
    await this.sendHomeAgentSettings();
    await this.sendCommitMessageSettings();
    await this.handleLoadMcpServers({ cliId: this.settingsManager.getDefaultCliId() });
    await this.postToWebview({ command: 'openProviderSettings', section });
  }

  private async postSwitchProviderMessage(providerId: string): Promise<void> {
    await this.postToWebview({ command: 'switchProvider', providerId });
  }

  private postToWebview(message: HostToWebviewMessage): Thenable<boolean> | undefined {
    const envelopes = this.threadEventAdapter.accept(message);
    const webview = this.view?.webview;
    if (!webview) {
      return undefined;
    }

    for (const envelope of envelopes) {
      void webview.postMessage(envelope);
    }
    return webview.postMessage(message);
  }

  private async replayBufferedThreadEvents(): Promise<void> {
    const webview = this.view?.webview;
    if (!webview) {
      return;
    }
    for (const envelope of this.threadEventAdapter.replayBuffered()) {
      await webview.postMessage(envelope);
    }
    await webview.postMessage({
      command: 'rendererRuntimeSnapshot',
      runs: this.threadEventAdapter.activeRuns(),
    });
  }

  stopAll(): void {
    this.sessionController.stopAll();
  }

  private async flushPendingRequests(): Promise<void> {
    while (this.view && this.pendingRequests.length > 0) {
      const request = this.pendingRequests.shift();
      if (request) {
        await this.handleAssistantRequest(request);
      }
    }
  }

  private async sendProfiles(options: AgentProfileStatusOptions = {}): Promise<void> {
    const profiles = await this.agentRuntime.getProfilesWithStatus(options);
    const installedProfiles = profiles.filter((profile) => profile.installed);
    this.profilesById.clear();
    installedProfiles.forEach((profile) => {
      this.profilesById.set(profile.id, profile);
    });
    const configuredDefaultProviderId = this.settingsManager.getDefaultCliId();
    const defaultProviderId = installedProfiles.some(
      (profile) => profile.id === configuredDefaultProviderId
    )
      ? configuredDefaultProviderId
      : installedProfiles[0]?.id || '';
    const storedProviderId = this.settingsManager.getStoredProviderId(installedProfiles);
    await this.updateProviderTitleContexts(profiles, storedProviderId ?? defaultProviderId);
    this.postToWebview({
      command: 'profiles',
      profiles: installedProfiles.map((profile) => ({
        ...profile,
        vscodeExtension: this.getProviderExtensionStatus(profile.id),
        webviewIcon: this.getProviderIconUris(profile.id),
      })),
      setupProfiles: profiles.map((profile) => this.toSetupProfile(profile)),
      defaultProviderId,
      activeProviderId: storedProviderId,
      activeAgentModeByProvider: this.settingsManager.getStoredAgentModeState(this.profilesById),
      contextOptions: this.settingsManager.getStoredContextOptions(),
      claudeTerminalBannerDismissed: this.state?.get<boolean>(
        CLAUDE_TERMINAL_BANNER_STATE_KEY,
        false
      ),
      taskBoardDismissed: this.state?.get<boolean>(TASK_BOARD_DISMISSED_STATE_KEY, false),
    });
    await this.invalidateContext();
  }

  private toSetupProfile(profile: CliProfile): SetupCliProfile {
    return {
      ...toCliSetupProfile(profile),
      webviewIcon: this.getProviderIconUris(profile.id),
    };
  }

  private async sendHomeAgentSettings(): Promise<void> {
    this.postToWebview({
      command: 'homeAgentSettings',
      settings: this.settingsManager.getHomeAgentSettings(),
    });
  }

  private async sendCommitMessageSettings(): Promise<void> {
    this.postToWebview({
      command: 'commitMessageSettings',
      settings: this.settingsManager.getCommitMessageSettings(),
    });
  }

  private async saveSettingsWithResult(
    section: 'agents' | 'commitMessage',
    save: () => Promise<void>
  ): Promise<void> {
    try {
      await save();
      this.postToWebview({
        command: 'settingsSaveResult',
        section,
        ok: true,
      });
    } catch (error) {
      this.postToWebview({
        command: 'settingsSaveResult',
        section,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async saveHomeAgentSettings(rawSettings: unknown): Promise<void> {
    const settings = this.settingsManager.normalizeHomeAgentSettings(rawSettings);
    const config = vscode.workspace.getConfiguration('agents-gui.home');
    await config.update(
      'visibleAgentIds',
      settings.visibleAgentIds,
      vscode.ConfigurationTarget.Global
    );
    await config.update('agentOrder', settings.agentOrder, vscode.ConfigurationTarget.Global);
    await this.sendHomeAgentSettings();
    await this.sendProfiles();
  }

  private async saveCommitMessageSettings(rawSettings: unknown): Promise<void> {
    const settings = this.settingsManager.normalizeCommitMessageSettings(rawSettings);
    const config = vscode.workspace.getConfiguration('agents-gui.commitMessage');

    await Promise.all([
      config.update('provider', settings.provider, vscode.ConfigurationTarget.Global),
      config.update('language', settings.language, vscode.ConfigurationTarget.Global),
      config.update('maxDiffChars', settings.maxDiffChars, vscode.ConfigurationTarget.Global),
    ]);

    await this.sendCommitMessageSettings();
  }

  private async handleLoadMcpServers(message: { cliId?: string }): Promise<void> {
    const cliId = message.cliId || this.settingsManager.getDefaultCliId();
    try {
      const snapshot = await this.mcpManager.snapshot(cliId);
      this.postToWebview({
        command: 'mcpServers',
        cliId,
        supported: snapshot.supported,
        configPath: snapshot.configPath,
        reason: snapshot.reason,
        servers: snapshot.servers,
      });
    } catch (error) {
      this.postToWebview({
        command: 'mcpServers',
        cliId,
        supported: false,
        reason: error instanceof Error ? error.message : String(error),
        servers: [],
      });
    }
  }

  private async handleSaveMcpServer(message: { cliId?: string; server?: unknown }): Promise<void> {
    const cliId = message.cliId || this.settingsManager.getDefaultCliId();
    const result = await this.mcpManager.upsert(
      cliId,
      (message.server ?? {}) as Record<string, unknown>
    );
    await this.postToWebview({
      command: 'mcpServerSaved',
      cliId,
      ok: result.ok,
      message: result.message,
      code: result.code,
    });
    await this.handleLoadMcpServers({ cliId });
    if (result.ok) {
      await this.invalidateContext(cliId);
    }
  }

  private async handleDeleteMcpServer(message: { cliId?: string; name?: string }): Promise<void> {
    const cliId = message.cliId || this.settingsManager.getDefaultCliId();
    const name = String(message.name || '').trim();
    if (!name) {
      return;
    }
    const confirmText = runtimeT(this.locale, 'mcpSettings.confirmDelete', { name });
    const choice = await vscode.window.showWarningMessage(
      confirmText,
      { modal: true },
      runtimeT(this.locale, 'mcpSettings.delete')
    );
    if (choice !== runtimeT(this.locale, 'mcpSettings.delete')) {
      return;
    }
    const result = await this.mcpManager.remove(cliId, name);
    await this.postToWebview({
      command: 'mcpServerSaved',
      cliId,
      ok: result.ok,
      message: result.message,
      code: result.code,
    });
    await this.handleLoadMcpServers({ cliId });
    if (result.ok) {
      await this.invalidateContext(cliId);
    }
  }

  private async handleToggleMcpServer(message: {
    cliId?: string;
    name?: string;
    enabled?: boolean;
  }): Promise<void> {
    const cliId = message.cliId || this.settingsManager.getDefaultCliId();
    const result = await this.mcpManager.setEnabled(
      cliId,
      String(message.name || ''),
      message.enabled !== false
    );
    await this.postToWebview({
      command: 'mcpServerSaved',
      cliId,
      ok: result.ok,
      message: result.message,
      code: result.code,
    });
    await this.handleLoadMcpServers({ cliId });
    if (result.ok) {
      await this.invalidateContext(cliId);
    }
  }

  private async updateProviderTitleContexts(
    profiles: CliProfile[],
    activeProviderId: string
  ): Promise<void> {
    const installedProviderIds = new Set(
      profiles.filter((profile) => profile.installed).map((profile) => profile.id)
    );

    await Promise.all([
      vscode.commands.executeCommand('setContext', 'agents-gui.activeProvider', activeProviderId),
      ...CLI_PROFILES.map((profile) =>
        vscode.commands.executeCommand(
          'setContext',
          `agents-gui.provider.${profile.id}.installed`,
          installedProviderIds.has(profile.id)
        )
      ),
    ]);
  }

  private getProviderExtensionStatus(providerId: string) {
    const bridge = getProviderExtensionBridge(providerId);
    if (!bridge) {
      return undefined;
    }

    return {
      extensionId: bridge.extensionId,
      displayName: bridge.displayName,
      installed: Boolean(vscode.extensions.getExtension(bridge.extensionId)),
    };
  }

  private async sendContextSummary(
    contextOptions: Partial<AssistantContextOptions>,
    cliId: string,
    requestId: string
  ): Promise<void> {
    if (this.latestContextRequestByCli.get(cliId) !== requestId) {
      return;
    }
    const options = this.settingsManager.resolveContextOptions(contextOptions);
    const snapshot = await this.contextCollector.collect(
      options,
      this.settingsManager.getContextLimits()
    );
    const defaultCliId = this.settingsManager.getDefaultCliId();
    const profile =
      this.profilesById.get(cliId) ??
      getCliProfile(cliId) ??
      this.profilesById.get(defaultCliId) ??
      getCliProfile(defaultCliId);
    const configuredModelId = profile?.configuredModel?.id;
    const baseSummary = this.contextCollector.summarize(snapshot);
    const workspaceBranch = await this.getWorkspaceBranch(baseSummary.workspacePath);
    const summary = profile
      ? {
          ...baseSummary,
          workspaceBranch,
          tokenUsage: countContextTokens(snapshot, profile, configuredModelId),
          contextWindowTokens: resolveContextWindowTokens(profile, configuredModelId),
        }
      : {
          ...baseSummary,
          workspaceBranch,
        };
    if (this.latestContextRequestByCli.get(cliId) !== requestId) {
      return;
    }
    this.postToWebview({
      command: 'contextSummary',
      requestId,
      cliId,
      summary,
    });
  }

  private invalidateContext(cliId?: string): Thenable<boolean> | undefined {
    return this.postToWebview({
      command: 'contextInvalidated',
      cliId,
    });
  }

  private async getWorkspaceBranch(workspacePath?: string): Promise<string | undefined> {
    if (!workspacePath) {
      return undefined;
    }

    try {
      const gitExtension = vscode.extensions.getExtension('vscode.git');
      if (!gitExtension) {
        return undefined;
      }

      const gitExports = gitExtension.isActive
        ? gitExtension.exports
        : await gitExtension.activate();
      const gitApi = gitExports?.getAPI?.(1);
      const repositories = Array.isArray(gitApi?.repositories)
        ? (gitApi.repositories as Array<{
            rootUri?: vscode.Uri;
            state?: { HEAD?: { name?: string } };
          }>)
        : [];
      const repository =
        repositories.find((item) => item.rootUri?.fsPath === workspacePath) ??
        repositories.find((item) => {
          const rootPath = item.rootUri?.fsPath;
          return Boolean(rootPath && workspacePath.startsWith(`${rootPath}${path.sep}`));
        }) ??
        repositories[0];
      const branch = String(repository?.state?.HEAD?.name || '').trim();
      return branch || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Chain requests by CLI provider to ensure serial execution.
   * - Same CLI provider requests execute sequentially
   * - Different CLI providers can execute in parallel
   * - Errors from previous requests are reported but don't block subsequent requests
   */
  private async handleAssistantRequest(message: AssistantWebviewRequest): Promise<void> {
    const cliId = this.settingsManager.resolveCliId(message);
    await this.requestQueue.enqueue(
      cliId,
      () => this.executeAssistantRequest(message),
      (error) => {
        const text =
          error instanceof Error
            ? error.message
            : runtimeT(this.locale, 'error.startFailed', { provider: cliId });
        this.postError(cliId, text, message.threadId);
      }
    );
  }

  private async executeAssistantRequest(message: AssistantWebviewRequest): Promise<void> {
    const cliId = this.settingsManager.resolveCliId(message);
    const profile = this.profilesById.get(cliId) ?? getCliProfile(cliId);
    if (!profile) {
      this.postError(
        cliId,
        runtimeT(this.locale, 'error.unknownProvider', { provider: cliId }),
        message.threadId
      );
      return;
    }

    const mode = normalizeMode(message.mode);
    const action = normalizeAction(message.action);
    const agentModes = getCliAgentMode(profile, message.agentMode);
    // Use the first mode for capability resolution and intent (primary mode)
    const primaryAgentMode = agentModes[0];
    const configuredModelId = profile.configuredModel?.id;
    const capabilityPolicy = resolveAgentCapabilityPolicy({
      intent: resolveAgentTaskIntent(action, primaryAgentMode.id),
      permissionPosture: 'workspace-write',
    });

    try {
      const capabilityResolution = this.agentCapabilityRegistry.resolve(cliId, capabilityPolicy);
      if (capabilityResolution.transport !== 'cli') {
        throw new AgentCapabilityResolutionError(
          'transport-not-supported',
          cliId,
          [],
          capabilityResolution.transport
        );
      }
    } catch (error) {
      this.postError(
        cliId,
        error instanceof AgentCapabilityResolutionError
          ? error.message
          : runtimeT(this.locale, 'error.startFailed', { provider: profile.name }),
        message.threadId
      );
      return;
    }

    const userText = (message.text ?? '').trim() || runtimeDefaultActionText(this.locale, action);
    const contextOptions = this.resolveContextOptionsForAction(action, message.contextOptions);

    const snapshot = await this.contextCollector.collect(
      contextOptions,
      this.settingsManager.getContextLimits()
    );
    const baseContextSummary: AssistantContextSummary = this.contextCollector.summarize(snapshot);
    const contextSummary = {
      ...baseContextSummary,
      tokenUsage: countContextTokens(snapshot, profile, configuredModelId),
    };
    if (actionRequiresActiveFile(action) && !snapshot.activeFile) {
      this.postError(cliId, runtimeT(this.locale, 'error.missingActiveFile'), message.threadId);
      return;
    }
    if (actionRequiresSelection(action) && !snapshot.selection) {
      this.postError(cliId, runtimeT(this.locale, 'error.missingSelection'), message.threadId);
      return;
    }

    const fileAttachments = await this.attachmentStore.materializeFileAttachments(
      (message.attachments ?? []).filter(
        (a): a is AssistantFileAttachmentInput =>
          a && typeof a === 'object' && (a.kind === 'file' || a.kind === 'directory')
      )
    );

    const imageAttachments = await this.attachmentStore.materialize(
      (message.attachments ?? []).filter(
        (a): a is any => a && typeof a === 'object' && a.kind === 'image'
      )
    );

    const attachments = [...imageAttachments, ...fileAttachments];

    const prompt = buildAssistantPrompt({
      provider: { id: profile.id, name: profile.name },
      mode,
      agentMode: {
        id: primaryAgentMode.id,
        label: primaryAgentMode.label,
        instruction: primaryAgentMode.instruction,
      },
      action,
      message: userText,
      attachments,
      conversationHistory: message.conversationHistory,
      context: snapshot,
      locale: this.locale,
    });

    if (this.sessionController.active(cliId)) {
      this.sessionController.replace(cliId);
    }

    // Build command arguments with multi-mode support for aider
    let initialInput: string | undefined = undefined;
    if (profile.inputMode === 'argument') {
      let args = [...profile.promptArgs];
      
      // Add mode flags for aider if multiple modes selected
      if (profile.supportMultiMode && agentModes.length > 1) {
        for (const agentMode of agentModes) {
          if (agentMode.id === 'edit') {
            args.push('--edit');
          } else if (agentMode.id === 'architect') {
            args.push('--architect');
          }
        }
      }
      
      initialInput = args.includes(prompt) ? prompt : [...args, prompt].join(' ');
    }

    const session = await this.agentRuntime.startPrompt(
      cliId,
      profile.inputMode === 'argument' ? initialInput : undefined
    );

    if (!session) {
      this.postError(
        cliId,
        runtimeT(this.locale, 'error.startFailed', { provider: profile.name }),
        message.threadId
      );
      return;
    }

    this.postToWebview({
      command: 'requestStarted',
      cliId,
      threadId: message.threadId ?? `${cliId}-unscoped`,
      sessionId: session.id,
      text: userText,
      mode,
      agentMode: primaryAgentMode.id,
      agentModeLabel: primaryAgentMode.label,
      action,
      actionLabel: runtimeActionLabel(this.locale, action),
      attachments,
      contextSummary,
    });
    this.sessionController.register(session);
    this.sessionController.armNoOutputNotice(session);

    if (profile.inputMode === 'stdin') {
      const sent = this.agentRuntime.sendInput(session.id, prompt, !profile.keepStdinOpen);
      if (!sent) {
        this.postError(
          cliId,
          runtimeT(this.locale, 'error.sendFailed'),
          message.threadId,
          session.id
        );
      }
    }
  }

  private handleStop(cliId: string): void {
    this.sessionController.stop(cliId);
  }

  private async openProviderExtension(cliId: string): Promise<void> {
    const bridge = getProviderExtensionBridge(cliId);
    const profile = this.profilesById.get(cliId) ?? getCliProfile(cliId);
    if (!bridge) {
      if (profile) {
        await this.openProviderCliTerminal(profile);
        return;
      }
      vscode.window.showInformationMessage(
        runtimeT(this.locale, 'providerExtension.notConfigured', { provider: cliId })
      );
      return;
    }

    const extension = vscode.extensions.getExtension(bridge.extensionId);
    if (extension) {
      await extension.activate();
      for (const command of bridge.openCommands) {
        try {
          await vscode.commands.executeCommand(command);
          return;
        } catch {
          // Try the next public command exposed by the provider extension.
        }
      }
    }

    if (profile && this.profilesById.has(profile.id)) {
      await this.openProviderCliTerminal(profile);
      return;
    }

    vscode.window.showWarningMessage(
      runtimeT(
        this.locale,
        extension ? 'providerExtension.openFailed' : 'providerExtension.notInstalled',
        {
          extension: bridge.displayName,
        }
      )
    );
    await vscode.commands.executeCommand(
      'workbench.extensions.search',
      `@id:${bridge.extensionId}`
    );
  }

  private async openProviderCliTerminal(profile: CliProfile): Promise<void> {
    let entry = this.providerClientTerminals.get(profile.id);
    if (!entry) {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const terminal = vscode.window.createTerminal({
        name: `Agents GUI Client: ${profile.name}`,
        cwd: workspaceFolder?.uri.fsPath,
      });
      entry = { terminal, started: false };
      this.providerClientTerminals.set(profile.id, entry);
    }

    entry.terminal.show();
    if (!entry.started) {
      entry.terminal.sendText(profile.command, true);
      entry.started = true;
    }
  }

  private async copyMessageText(messageText: unknown): Promise<void> {
    const text = typeof messageText === 'string' ? messageText.trim() : '';
    if (!text) {
      return;
    }
    await vscode.env.clipboard.writeText(text);
    vscode.window.showInformationMessage(runtimeT(this.locale, 'notification.messageCopied'));
  }

  private async saveSelectionState(message: unknown): Promise<void> {
    if (!this.state || !message || typeof message !== 'object') {
      return;
    }

    const payload = message as {
      activeProviderId?: unknown;
      activeAgentModeByProvider?: unknown;
      contextOptions?: unknown;
      claudeTerminalBannerDismissed?: unknown;
      taskBoardDismissed?: unknown;
    };
    const providerId = typeof payload.activeProviderId === 'string' ? payload.activeProviderId : '';
    if (providerId && getCliProfile(providerId)) {
      await this.state.update(LAST_PROVIDER_STATE_KEY, providerId);
      await vscode.commands.executeCommand('setContext', 'agents-gui.activeProvider', providerId);
    }

    await this.state.update(
      AGENT_MODE_STATE_KEY,
      this.settingsManager.normalizeAgentModeState(
        payload.activeAgentModeByProvider,
        this.profilesById
      )
    );
    await this.state.update(
      CONTEXT_OPTIONS_STATE_KEY,
      normalizeContextOptions(payload.contextOptions)
    );
    await this.state.update(
      CLAUDE_TERMINAL_BANNER_STATE_KEY,
      payload.claudeTerminalBannerDismissed === true
    );
    await this.state.update(TASK_BOARD_DISMISSED_STATE_KEY, payload.taskBoardDismissed === true);
  }

  private resolveContextOptionsForAction(
    action: AssistantActionId,
    overrides: Partial<AssistantContextOptions> = {}
  ): AssistantContextOptions {
    const options = this.settingsManager.resolveContextOptions(overrides);
    if (actionRequiresActiveFile(action)) {
      options.includeCurrentFile = true;
    }

    return options;
  }

  private postError(cliId: string, text: string, threadId?: string, sessionId?: string): void {
    this.postToWebview({
      command: 'error',
      cliId,
      text,
      threadId,
      sessionId,
    });
  }

  private registerDevelopmentWebviewWatcher(): void {
    if (this.extensionMode !== vscode.ExtensionMode.Development) {
      return;
    }

    const assets = webviewAssetPaths(this.extensionUri);
    const pattern = new vscode.RelativePattern(this.extensionUri, `media/{${assets.join(',')}}`);
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const scheduleReload = () => this.scheduleWebviewReloadForDevelopment();

    this.disposables.push(
      watcher,
      watcher.onDidChange(scheduleReload),
      watcher.onDidCreate(scheduleReload),
      watcher.onDidDelete(scheduleReload)
    );
  }

  private scheduleWebviewReloadForDevelopment(): void {
    if (this.webviewReloadTimer) {
      clearTimeout(this.webviewReloadTimer);
    }

    this.webviewReloadTimer = setTimeout(() => {
      this.webviewReloadTimer = undefined;
      this.reloadWebviewForDevelopment();
    }, 120);
  }

  private reloadWebviewForDevelopment(): void {
    if (!this.view) {
      return;
    }

    this.webviewAssetVersion = Date.now();
    this.view.webview.html = this.getHtml(this.view.webview);
    void this.sendProfiles();
  }

  private getWebviewUri(webview: vscode.Webview, ...paths: string[]): string {
    const uri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...paths)).toString();
    const separator = uri.includes('?') ? '&' : '?';
    return `${uri}${separator}v=${this.webviewAssetVersion}`;
  }

  private getProviderIconUris(providerId: string) {
    const iconPaths = providerIconPaths(this.extensionUri, providerId);
    if (!iconPaths || !this.view) {
      return undefined;
    }

    return {
      light: this.getWebviewUri(this.view.webview, 'media', ...iconPaths.light.split('/')),
      dark: this.getWebviewUri(this.view.webview, 'media', ...iconPaths.dark.split('/')),
    };
  }

  private getHtml(webview: vscode.Webview): string {
    return renderWebviewHtml({
      extensionUri: this.extensionUri,
      webview,
      locale: this.locale,
      codexRendererEnabled: this.isCodexRendererEnabled(),
    });
  }

  private isCodexRendererEnabled(): boolean {
    if (this.codexRendererDisabledForSession) {
      return false;
    }
    return (
      this.extensionMode === vscode.ExtensionMode.Development ||
      vscode.workspace
        .getConfiguration('agents-gui')
        .get<boolean>('experimental.codexRenderer', false)
    );
  }

  private async disableCodexRenderer(): Promise<void> {
    this.codexRendererDisabledForSession = true;
    await vscode.workspace
      .getConfiguration('agents-gui')
      .update('experimental.codexRenderer', false, vscode.ConfigurationTarget.Global);
    if (this.view) {
      this.webviewAssetVersion = Date.now();
      this.view.webview.html = this.getHtml(this.view.webview);
      await this.sendProfiles();
    }
  }

  dispose(options: { disposeContextCollector?: boolean } = {}): void {
    if (this.webviewReloadTimer) {
      clearTimeout(this.webviewReloadTimer);
      this.webviewReloadTimer = undefined;
    }
    this.sessionController.dispose();
    this.providerClientTerminals.clear();
    if (options.disposeContextCollector) {
      this.contextCollector.dispose();
    }
    this.disposables.forEach((disposable) => disposable.dispose());
    this.disposables = [];
    this.view = undefined;
  }
}

function normalizeMode(_mode?: AssistantMode): AssistantMode {
  return 'agent';
}

function normalizeAction(action?: AssistantActionId): AssistantActionId {
  switch (action) {
    case 'explainSelection':
    case 'reviewFile':
    case 'generateTests':
    case 'refactorSelection':
    case 'freeform':
      return action;
    default:
      return 'freeform';
  }
}

function normalizeContextOptions(value: unknown): Partial<AssistantContextOptions> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const record = value as Record<string, unknown>;
  const result: Partial<AssistantContextOptions> = {};
  for (const key of [
    'includeWorkspace',
    'includeCurrentFile',
    'includeSelection',
    'includeDiagnostics',
  ] as const) {
    if (typeof record[key] === 'boolean') {
      result[key] = record[key];
    }
  }
  return result;
}
