/**
 * Container — 依赖装配与事件接线（v0.2.0 增量重构）。
 *
 * 依赖方向：extension(ui/chatPanel) → host(hostRuntime/serviceAssembly/桥) → @zcode/*。
 * 这里是唯一把所有模块接在一起的地方，extension.ts 保持薄壳。
 *
 * - Agent 传输层由 @zcode/services 承担（zcodeStdioTransport spawn + 进程管理）；
 * - 会话/审批/时间线 UI 由 @zcode/ui 承担（webview React）；
 * - 审批的 VS Code 原生面（diff/危险命令对话框）经 PlatformRpcHandler 的
 *   showDiff/showTextDocument 由 webview 侧路由触发；
 *   「本次会话允许」改为 settings 写回（appendSessionAllowlist，P0-8 写回面），
 *   host 侧不再持有 ApprovalService 实例（其内核类保留，见 approvals/approvalService.ts）。
 */

import type { Disposable, ExtensionContext } from "vscode";
import { commands, env, languages, Uri, window, workspace } from "vscode";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { CliLocator } from "./cli/cliLocator";
import { createResolveFileDropPathsMethod } from "./host/fileDropPlatformMethod";
import { createModelhubFetchModelsMethod } from "./host/modelhubPlatformMethod";
import { isPathInsideWorkspace } from "./host/pathContainment";
import {
  createCodeActionEntry,
  registerEditorCommands,
} from "./features/editorCommands";
import { trackRecentEdits } from "./features/contextCollector";
import { createGenerateText } from "./features/oneShotText";
import { createQuickEditContentProvider } from "./features/quickEdit";
import { GodeCodeActionProvider } from "./features/codeActions";
import { setLogSink } from "./features/logger";
import { primaryWorkspacePath } from "./features/featureConfig";
import { buildDiagnosticsExportContent } from "./ui/diagnosticsBuffer";
import { ChatPanel, CHAT_VIEW_ID, setSidebarVisibleSeedProvider } from "./ui/chatPanel";
import { ChatEditorPanel } from "./ui/chatEditorPanel";
import { Diagnostics } from "./ui/diagnostics";
import { DiffViewer } from "./ui/diffViewer";
import { StatusBar } from "./ui/statusBar";
import {
  CLI_NOT_FOUND_LOG,
  WelcomePage,
  type WelcomeCardItem,
} from "./ui/welcomePage";
import { ExtensionStore } from "./store";
import {
  readConfig,
  readHostSettingsSnapshot,
  readGodeSetting,
  writeGodeSetting,
} from "./config";
import {
  IMcpSyncService,
  IProjectService,
  IZCodeAgentService,
  IZCodeSessionService,
  IZCodeTaskService,
  type IServiceAccessor,
} from "@zcode/services";
import type { SaveCliMcpToUserDirectoryRequest } from "@zcode/shared";
import { ensureWorkspaceProjectBinding } from "./features/workspaceProjectBinding";
import { writeStateQuietly } from "./features/stateWrite";
import {
  HostSettingsBridge,
  mergeAllowlistRules,
  normalizeAdditionalDirectories,
  normalizeSettingsSnapshot,
  normalizeToolRules,
  resolveZcodeAgentSpawnCommand,
} from "./host/hostSettingsBridge";
import { SessionsIndexBridge } from "./host/sessionsIndexBridge";
import { HostRuntime } from "./host/hostRuntime";
import { createPluginServices, type PluginServiceAssembly } from "./host/serviceAssembly";
import type { PlatformMethodHandler } from "./host/platformRpcHandler";
import { RuntimeController } from "./runtimeController";
import { probeCapabilitiesFrame } from "./webview-react/capabilities";
import {
  createWorkspaceSessions,
  folderKey,
} from "./webview-react/session/workspaceSessions";
import { sessionAllowlistRule } from "./approvals/approvalService";
import { normalizeMcpServersForSettings } from "./configSettings";
import type { WorkspaceHostFramePayload } from "./host/hostFrameKinds";
import { registerHostCommands } from "./commands/hostCommands";
import { ChangesDiffOpener } from "./host/pendingChanges/diffOpener";
import { parsePatchHunks } from "./host/pendingChanges/beforeContent";
import { ChangesService } from "./host/pendingChanges/changesService";
import type { ChangesAgentService, PersistedChanges } from "./host/pendingChanges/changesService";
import { DebouncedPersister } from "./host/pendingChanges/debouncedPersister";
import { SessionDiscovery } from "./host/pendingChanges/sessionDiscovery";

/** 指令导入的单文件内容上限（importWorkspaceInstructions，组4 一次性导入面）。 */
const INSTRUCTION_IMPORT_LIMIT_BYTES = 512 * 1024;
/** 文本附件上限（增量审查 X5）：createTempTextAttachment 的 text 无界会把宿主磁盘当存储用。 */
const TEMP_TEXT_ATTACHMENT_LIMIT_BYTES = 2 * 1024 * 1024;
/**
 * saveFile sourceUrl 的 scheme 白名单（增量审查 X5）：sourceUrl 走宿主侧 fetch，
 * 与 openExternal 的 scheme 白名单同口径收敛——file:/blob: 等 scheme 在宿主侧
 * 本就不可拉取（undici 不支持），白名单把模糊失败变成可读错误并杜绝后续引入
 * 新 scheme 处理时的越权面。
 */
const SAVE_FILE_SOURCE_SCHEMES = ["http", "https", "data"];

/** 会话标签共享态的 workspaceState 键（多页签/多对话页同步的 host 侧存储）。 */
const SESSION_TABS_HOST_KEY = "gode.sessionTabs.host";
/**
 * 工作区侧栏显隐偏好的 globalState 键。
 *
 * 用 globalState（跨工作区）而不是 workspaceState：这是"用户怎么用界面"的偏好，
 * 与具体工程无关；用户在一个窗口收起侧栏，不该在另一个工程里又弹回来。
 */
const WORKSPACE_SIDEBAR_VISIBLE_KEY = "gode.workspaceShell.sidebarVisible";

export interface Container {
  chatPanel: ChatPanel;
  chatEditorPanel: ChatEditorPanel;
  hostRuntime: HostRuntime;
  runtimeController: RuntimeController;
  sessionsIndex: SessionsIndexBridge;
  statusBar: StatusBar;
  diagnostics: Diagnostics;
  diffViewer: DiffViewer;
  /** pending-changes 追踪服务（notifySessionCreated 直传驱动）。 */
  changesService: ChangesService;
  /** onboarding 引导面（P1-10.2/P1-10.3；CLI 未找到时自动呈现，T13）。 */
  welcomePage: WelcomePage;
  /** 3 步上手卡命令面（P1-10.2「随时可看」入口；CLI 实况由容器闭包读取）。 */
  presentOnboarding(): Promise<void>;
  /**
   * 首次打开对话的一次性上手卡（globalState 标记，仅首次呈现；openChat/newSession/
   * newChatTab 等入口经 registerCommands 注入的 firstOpen 钩子触发）。
   */
  presentOnboardingOnce(): void;
  services: PluginServiceAssembly;
  dispose(): Promise<void>;
}

export async function createContainer(
  context: ExtensionContext,
): Promise<Container> {
  const diagnostics = new Diagnostics();
  const statusBar = new StatusBar();
  /**
   * 持久化写入的失败汇报面（4 处 Memento 写入共用）。
   * 写入失败可降级（下次再写），但必须留痕：静默失败会让"偏好/会话标签丢失"
   * 这类问题完全无法归因。
   */
  const logPersistFailure = (message: string): void => diagnostics.log(message);
  // store 的三处 Memento 写统一走 writeStateQuietly 收口（审查 medium 修复），
  // 失败经诊断通道留痕，不再裸 void 成未处理 Promise 拒绝。
  const store = ExtensionStore.fromContext(context, logPersistFailure);
  const diffViewer = new DiffViewer();
  // per-folder 会话键控（P1-1.5/P1-2 host 半）：webview 侧 workspaceSessions 与
  // host 编排共用同一 ExtensionStore 键空间（只读复用 + 编排层写穿透）。
  const workspaceSessions = createWorkspaceSessions(store);
  const listFolders = () =>
    (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);

  /** chat 侧文件路径（绝对为主）→ 工作区根解析兜底的 Uri（编辑器直开路由用）。 */
  const resolveWorkspaceUri = (path: string): Uri => {
    if (isAbsolute(path)) return Uri.file(path);
    const root = listFolders()[0];
    return Uri.file(root ? join(root, path) : path);
  };

  // ── 设置桥（code.* → create/resume/spawn 参数；先于 services 装配） ──
  const settingsBridge = new HostSettingsBridge(
    readHostSettingsSnapshot,
    (handler) =>
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("gode.")) handler();
      }),
  );

  // ── Agent 命令解析：cliLocator（保留改造）→ zcodeAgentCommandResolver ──
  // let：onboarding「重新检测」（P1-10.2）更新 CLI 面后，resolver 闭包按活绑定读新值。
  // 探测优先级：cliPath 设置 → PATH → 内置 bundle（cli-bundle/zcode.cjs，随 vsix 分发、
  // 与 monorepo 同 commit 构建；JS 入口经宿主 Node + ELECTRON_RUN_AS_NODE spawn）。
  const locator = new CliLocator(
    process.env["PATH"] ?? "",
    join(context.extensionUri.fsPath, "cli-bundle", "zcode.cjs"),
  );
  const cliPathOverride = readConfig().cliPath;
  let cliInfo = await locator.locate(cliPathOverride || undefined);
  if (!cliInfo) {
    // 诊断语义与 src/ui/welcomePage.ts 的 CLI_NOT_FOUND_LOG 同源（P1-10.2 引导对接面）。
    diagnostics.log(CLI_NOT_FOUND_LOG);
  }

  // （历史说明：v0.2.0 早期曾向 globalStorage/provider 种空 Release 并将数据根隔离到
  // globalStorage；M2 起改为共享桌面端 ~/.zcodium + CLI 完整内置目录（见上），空种子
  // 与隔离数据根均已退役。EMPTY_ZCODE_BUILTIN_RELEASE_JSON 常量与 providerConfigSeed
  // 测试保留（releaseSchema 契约样本）。）

  // ── 服务装配（数据根 = 桌面端默认 ~/.zcodium，与桌面共享会话/模型/登录态；频道白名单裁剪） ──
  // PRD §1.1 口径：「插件不复制 Agent 逻辑，但共享同一套会话存储」——不设 dataRootDir
  // 即回落 services 默认根（homedir/.zcodium）。代价：桌面端与插件同时运行时可能争用
  // CLI 存储锁（agents-state.json.lock）；zcodium-vscode PRD §8.4 的存储冲突门在共享
  // 模式下是已知取舍。
  // 内置 Provider 目录用 CLI 构建产物里的完整目录（cli-bundle/provider/zcode-builtin.json，
  // 含内置模型名单），不再是空 Release——添加模型弹窗的智能配置/检测可用模型才有数据源。
  // 工具面注入点（P1-3，勘察风险 1 裁决）：resolver 每次 spawn 调用（services 进程管理
  // zcodeAgentProcessManager 保证），因此这里按次读 HostSettingsBridge 快照，把
  // allowlist/denylist 编译为 --allowed-tools/--disallowed-tools 旗标；settings 变更 =
  // 下次 spawn 生效（不做运行中进程的热更新）。
  const services = createPluginServices({
    // 数据根隔离（测试/冒烟专用）：真机冒烟用隔离的 user-data-dir 起 IDE，但扩展默认
    // 写真实数据根（~/.zcodium）——每跑一次就把临时工作区注册成一个真工程，用户侧栏
    // 因此堆出「ws (43)…ws (47)」这种垃圾分组。显式设置 ZCODE_DATA_ROOT 时重定向，
    // 未设置（正常使用）保持共享桌面端存储的既有口径不变。
    ...(process.env.ZCODE_DATA_ROOT ? { dataRootDir: process.env.ZCODE_DATA_ROOT } : {}),
    zcodeBuiltinProviderConfigFilePath: join(
      context.extensionUri.fsPath,
      "cli-bundle/provider/zcode-builtin.json",
    ),
    zcodeAgentCommandResolver: (spawnContext) => {
      if (!cliInfo) return null;
      // spawn argv 只含协议服务参数；工具规则经 createSession/resumeSession 协议参数下发
      // （真机教训：--allowed-tools 等 TUI 旗标不被 app-server 接受，会引发崩溃风暴）。
      const spawn = resolveZcodeAgentSpawnCommand(cliInfo.path, {
        nodeScript: cliInfo.nodeScript === true,
      });
      diagnostics.log(`[agent-spawn] spawn（workspace=${spawnContext.workspacePath}）`);
      return spawn;
    },
    zcodeAgentSpawnFallbackCwd:
      workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
  });

  // ── IDE 工程绑定（spec: ide-workspace-project-binding） ──
  // 新建任务要落进 IDE 当前工程的分组：先把打开的 folder 幂等注册为本地工程
  // （已有声明该根目录的工程则复用）；失败降级为任务未归类，不阻断对话面。
  const bindWorkspaceProjects = (): void => {
    void ensureWorkspaceProjectBinding({
      listFolders,
      getProjectService: () => services.services.get(IProjectService),
    });
  };
  bindWorkspaceProjects();

  // ── per-folder 会话索引桥（T06/T09 host 半：zcode-session 频道聚合 + 多根 QuickPick） ──
  const sessionsIndex = new SessionsIndexBridge({
    sessionService: services.services.get(IZCodeSessionService),
    workspaceSessions,
    listFolders,
    pickFolder: async (folders) =>
      (await window.showQuickPick(folders, {
        placeHolder:
          "选择 Gode 会话归属的 workspace folder（P1-2：会话按 folder 独立）",
        canPickMany: false,
      })) ?? null,
    log: (message) => diagnostics.log(message),
  });

  // ── 平台方法实现（host 端 VS Code API 落地面） ──
  // runtimeController 双向依赖（plat 写会话键 ↔ controller 持 agentService）：经占位解环。
  const runtimeControllerPlaceholder: { current?: RuntimeController } = {};
  // 聊天卡片「审查」用的原生双栏 diff，装配晚于平台方法表，占位懒解引用。
  const diffOpenerPlaceholder: { current?: ChangesDiffOpener } = {};
  const changesServicePlaceholder: { current?: ChangesService } = {};
  const platformMethods = new Map<string, PlatformMethodHandler>(
    Object.entries(
      buildPlatformMethods({
        context,
        log: (message) => diagnostics.log(message),
        diffViewer,
        store,
        statusBar,
        sessionsIndex,
        runtimeController: () => runtimeControllerPlaceholder.current,
        resolveWorkspaceUri,
        diffOpener: () => diffOpenerPlaceholder.current,
        changesService: () => changesServicePlaceholder.current,
        primaryFolder: () => listFolders()[0],
        // exportLogs 聚合源（§7.10）：输出通道内存镜像读取面（Diagnostics 持有）。
        diagnosticsSnapshot: () => diagnostics.snapshotLines(),
        // P1-1.1 降级列表数据源（M18）：workspaceSessions 键空间的只读投影。
        latestSessionIdByFolder: () => {
          const table: Record<string, string | undefined> = {};
          for (const folder of listFolders()) {
            const key = folderKey(folder);
            table[key] = workspaceSessions.get(key);
          }
          return table;
        },
        // MCP 本机目录读写（P1-8）：进程内 mcp-sync 服务懒取（ServiceCollection 已装配）。
        mcpSyncService: () => services.services.get(IMcpSyncService),
      }),
    ),
  );

  // ── 桥运行时 + 面板 ──
  const hostRuntime = new HostRuntime({
    services: services.services,
    exposurePolicy: services.exposurePolicy,
    platformMethods,
    settingsBridge,
    // renderer 就绪 → 下发初始 host 帧（§2.2；M15 修复：原为空钩子）。
    // theme/locale/workspace 快照读 vscode API；初始帧经 postById 定向投递到刚就绪
    // 的连接（visibility 不再生产：多形态并存后广播会跨页污染，见 chatPanel.ts）。
    sendInitialFrames: (push) => {
      push("theme", window.activeColorTheme.kind);
      push("locale", env.language);
      const payload: WorkspaceHostFramePayload = {
        kind: "workspace-changed",
        folders: (workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        activeFolder: workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
      };
      push("workspace", payload);
    },
    // 编辑器标签 UI 上行 → 回写对应 WebviewPanel 标题（会话标题/忙态前缀；
    // chatEditorPanel 声明在后，回调运行时才解引用，TDZ 无虞）。
    onEditorTabUi: (connectionId, payload) => {
      chatEditorPanel.handleEditorTabUi(connectionId, payload);
    },
    // 会话标签共享态持久化（多页签/多对话页同步的 host 侧存储）。
    sessionTabsPersistence: {
      read: () => context.workspaceState.get<unknown>(SESSION_TABS_HOST_KEY) ?? null,
      write: (value) => {
        // 不用 `void .update(...)`：拒绝就是未捕获的 Promise 拒绝（见 stateWrite 头注）。
        writeStateQuietly(context.workspaceState, SESSION_TABS_HOST_KEY, value, logPersistFailure);
      },
    },
    // 侧栏显隐偏好上行 → globalState。webview 的 localStorage 按 origin 隔离（每个
    // 页签一个），跨页签/重启只能走这条；bootstrap 注入见 setSidebarVisibleSeedProvider。
    onWorkspaceSidebarVisible: (visible) => {
      writeStateQuietly(
        context.globalState,
        WORKSPACE_SIDEBAR_VISIBLE_KEY,
        visible,
        logPersistFailure,
      );
    },
    // 空态「历史会话」CTA 已移除（与 IDE 原生标签视觉重复）；历史入口保留
    // 编辑器 title 按钮 + gode.pickSession 命令面板。
    log: (message) => diagnostics.log(message),
  });

  // ── 薄编排（Agent 生命周期 + resume 编排，P1-6 崩溃横幅/自动恢复） ──
  const runtimeController = new RuntimeController({
    agentService: hostRuntime.agentService,
    settingsBridge,
    workspaceSessions,
    listFolders,
    log: (message) => diagnostics.log(message),
    events: {
      onStateChange: (state) => statusBar.setState(state),
      onRuntimeRestart: (outcome) => {
        // 横幅帧（P1-6：换代→横幅→自动恢复→失败降级）；载荷形状见 hostFrameKinds.ts。
        hostRuntime.pushHostFrame("restart", outcome);
      },
      onSessionRestoreFailure: (failure) => {
        // 修复（审查 medium）：纠正帧只在键悬空（dangling=true，会话实体确认不存在）
        // 时发——webview 可能已按 bootstrap data-session-id 订阅失效会话（HTML 构建
        // 早于恢复完成，竞态固有）→ session-switch null 拉回草稿态，避免
        // fault.subscribe.sessionNotFound 错误卡住对话区。瞬时故障（spawn/超时/
        // settings 非法）绑定保留待重试，广播 null 会把正在对话的页错误拉回草稿。
        if (!failure.dangling) {
          diagnostics.log(
            `[runtime] 恢复失败（瞬时，绑定保留）：folder=${failure.folder} sessionId=${failure.sessionId} error=${failure.error}`,
          );
          return;
        }
        diagnostics.log(
          `[runtime] 恢复失败纠正：folder=${failure.folder} → webview 回草稿态`,
        );
        hostRuntime.pushHostFrame("session-switch", { sessionId: null });
      },
    },
  });
  runtimeControllerPlaceholder.current = runtimeController;

  // ── 原生编辑器 / 双栏 diff（聊天卡片「打开」「审查」的宿主落地面）──
  // 「文件改动历史」TreeView 及其会话订阅、状态栏角标、命令族已整体移除；
  // 只保留 diffOpener，供 openPatchDiffInEditor 复用 zcode-before 反向应用管线。
  const changesDiffOpener = new ChangesDiffOpener();
  diffOpenerPlaceholder.current = changesDiffOpener;
  context.subscriptions.push(changesDiffOpener.register(), {
    dispose: () => changesDiffOpener.dispose(),
  });

  // ── pending-changes 追踪（spec: docs/spec/vscode-pending-changes.md；用户重构版）──
  // ChangesService 追踪当前会话的轮级文件改动（pending/history）；通过
  // notifySessionCreated/Deleted + restore 双钩子直传 sessionId+folder。
  const agentServiceForChanges: ChangesAgentService = hostRuntime.agentService;
  const changesPersister = new DebouncedPersister(
    (state: unknown) => store.setPendingChanges(state as PersistedChanges),
    250,
  );
  const pendingChangesService = new ChangesService({
    agentService: agentServiceForChanges,
    sessionId: "",
    workspaceRoot: () => listFolders()[0] ?? null,
    readFile: async (absPath: string) =>
      new TextDecoder().decode(await workspace.fs.readFile(Uri.file(absPath))),
    clientId: store.getChangesClientId(),
    persist: (state) => changesPersister.push(state),
    loadPersisted: () => store.getPendingChanges(),
    showWarning: (message) => void window.showWarningMessage(`Gode：${message}`),
    openDiff: (request) => changesDiffOpener.openPendingDiff(request),
    log: (message) => diagnostics.log(message),
  });
  changesServicePlaceholder.current = pendingChangesService;
  // 账本诊断：撤销路径收敛的帧级证据 → 扩展输出通道。
  pendingChangesService.trackerDiagnostics = (message) => diagnostics.log(`[pending-changes] ${message}`);
  // 状态栏待审角标：pending 数量变化 → statusBar（重构时丢失的投影面，恢复接线）。
  pendingChangesService.onChange((snapshot) => {
    statusBar.setPendingChanges(snapshot.pending.length);
  });
  const sessionDiscovery = new SessionDiscovery({
    agentService: agentServiceForChanges,
    workspaceRoot: () => listFolders()[0] ?? null,
    onSessionDiscovered: (sessionId, _root) => {
      // index 发现的新会话自动重指（notifySessionCreated 不可靠时的兜底发现层）。
      pendingChangesService.setSession(sessionId, listFolders()[0] ?? null);
    },
    log: (message) => diagnostics.log(message),
  });
  sessionDiscovery.start();
  context.subscriptions.push({
    dispose: () => {
      sessionDiscovery.dispose();
      // 修复（审查 medium）：必须先 dispose 内层 ChangesService（其 dispose 会
      // flush 内部 DebouncedPersister，尾笔经 persist 推进外层合批器），再
      // dispose 外层——dispose = flush + 落闸，尾笔同步落盘。此前顺序是
      // 「flush 外层 → dispose 内层」：外层 flush 只写得出内层此前已推来的笔，
      // 内层 dispose→flush 的尾笔经外层 push 重新进入 250ms trailing 调度
      // （外层只 flush 未 dispose，disposed 仍 false），窗口关闭进程退出时
      // timer 未触发即丢，重启恢复的 pending/history 缺最近一笔（如刚做出的
      // 保留/撤销决议回滚）。
      pendingChangesService.dispose();
      changesPersister.dispose();
    },
  });

  // ── 状态栏投影（P0-2/P0-9）：Agent 生命周期事件 → setState（审批角标接 plat 上报面） ──
  // capabilities 横切生产面（T07「接线后行为」+ FR-A13 残余吸收，closeout-2）：agent
  // 就绪即探测能力面（编排见 webview-react/capabilities.ts probeCapabilitiesFrame），
  // 经 capabilities 帧下发 webview。full 模式单通道（§8.5）下进程内栈永不 spawn →
  // 本事件不触发 → 恒无帧，App 静默。
  const pushCapabilitiesFrame = (event: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): void => {
    void probeCapabilitiesFrame({
      agentService: hostRuntime.agentService,
      workspaceTarget: {
        workspacePath: event.workspacePath,
        ...(event.workspaceIdentity
          ? { workspaceIdentity: event.workspaceIdentity }
          : {}),
      },
      log: (message) => diagnostics.log(message),
    })
      .then((payload) => hostRuntime.pushHostFrame("capabilities", payload))
      .catch((error: unknown) => {
        diagnostics.log(
          `[capabilities] 能力帧生产异常：${error instanceof Error ? error.message : String(error)}`,
        );
      });
  };
  const lifecycleDisposable =
    hostRuntime.agentService.onAgentRuntimeLifecycle?.((event) => {
      statusBar.setState(event.state === "available" ? "ready" : "starting");
      // 探测是控制面读（不落盘、不建会话），fire-and-forget：失败已收敛为帧载荷，不外抛。
      if (event.state === "available") pushCapabilitiesFrame(event);
    });
  if (lifecycleDisposable) context.subscriptions.push(lifecycleDisposable);

  // ── 侧栏对话面（插件原生形态）：webview 挂载与 full/server 形态同源的桌面 Root， ──
  // ── 服务走进程内 ServiceCollection（与桌面 host 同一装配入口 createLocalServices）。──
  // bootstrap data-session-id：优先运行时已验证（activeSessions = restore 成功面），
  // 恢复尚未完成时乐观回落持久化键（失败由 onSessionRestoreFailure 纠正帧兜底）。
  const resolveInitialSessionId = (folder: string): string | null =>
    runtimeController.activeSession(folder) ??
    workspaceSessions.get(folderKey(folder)) ??
    null;
  // 侧栏版对话是**独立可用面**，不再做「可见即跳编辑器标签」：那条跳板会连带触发
  // 编辑器面板的收栏副作用，把用户刚点开的侧栏面板关掉（「弹出个窗口然后秒关」缺陷）。
  // 标签页形态的入口全部显式：标题栏 + / 历史会话、状态栏新建页签、gode.openChat
  // 命令与通知动作按钮。
  // 侧栏显隐偏好的宿主侧读取面：注入 globalState 投影，供 webview HTML 骨架
  // （data-sidebar-visible）在**渲染前**拿到真实偏好——localStorage 跨 webview 不共享。
  setSidebarVisibleSeedProvider(() => {
    const stored = context.globalState.get<unknown>(WORKSPACE_SIDEBAR_VISIBLE_KEY);
    return typeof stored === "boolean" ? stored : null;
  });
  const chatPanel = new ChatPanel(context.extensionUri, hostRuntime, resolveInitialSessionId);
  // 编辑器标签页形态（可拖动/拆分/移动）：与侧栏共用同一 Root 与 hostRuntime 多连接桥。
  // 这里**不再注入「收栏让位谓词」**：收栏兜底整体删除（它会关掉承载自身面板的辅助栏，
  // 导致面板被销毁、下次点 + 又重建一个新页签；详见 chatEditorPanel 文件头）。
  const chatEditorPanel = new ChatEditorPanel(
    context.extensionUri,
    hostRuntime,
    resolveInitialSessionId,
  );

  // ── 服务调用统一路由（PRD §8.5 单通道） ──
  // 进程内 ServiceCollection 直取（命令面只用 agent/task 两服务；编辑器命令与
  // 一次性生成都走这条通道，无 WS/握手/项目注册面）。
  const runWithServices = <T>(
    run: (accessor: IServiceAccessor) => Promise<T>,
  ): Promise<T> => {
    const paneAccessor = {
      zcodeAgentService: services.services.get(IZCodeAgentService),
      zcodeTaskService: services.services.get(IZCodeTaskService),
    } as unknown as IServiceAccessor;
    return run(paneAccessor);
  };

  // ── onboarding 引导面（T13，P1-10.2/P1-10.3）：welcomePage 纯层 + vscode 端口落地 ──
  // - CLI 未找到 → 信息条引导（「重新检测」入口；检测事实已按 [cli] 行写诊断，不重复）；
  // - 3 步上手卡：QuickPick 卡面（说明项 + 重新检测 + Claude 导入入口）；
  // - Claude 导入入口走组4 面板 open-panel 帧（import-claude-sessions），不改组4 文件。
  const welcomePage = new WelcomePage({
    log: (message) => diagnostics.log(message),
    showInformation: (message, actions) =>
      Promise.resolve(window.showInformationMessage(message, ...actions)),
    showCard: async (items: readonly WelcomeCardItem[]) => {
      const picked = await window.showQuickPick([...items], {
        placeHolder: "Gode Agent：3 步上手",
        canPickMany: false,
      });
      return picked?.action;
    },
    revealChat: () => chatEditorPanel.reveal(),
    revealClaudeImportPanel: () => {
      // open-panel 是 UI 定向帧：只投给最近活动的对话页（广播会让两页同时弹面板）。
      hostRuntime.pushToActiveHostFrame("open-panel", {
        panel: "import-claude-sessions",
      });
      chatEditorPanel.reveal();
    },
    showLogs: () => diagnostics.show(),
    recheckCli: async () => {
      const found = await locator.locate(readConfig().cliPath || undefined);
      cliInfo = found;
      if (found) {
        // 等价 restartAgent 命令语义：释放运行时，下次对话经新 CLI 面重拉。
        services.services.get(IZCodeAgentService).disposeAll();
      }
      return found !== null;
    },
  });

  // ── renderer 就绪 → 下发初始 host 帧（theme/locale/workspace/可见性） ──
  context.subscriptions.push(
    window.onDidChangeActiveColorTheme((theme) => {
      hostRuntime.pushHostFrame("theme", theme.kind);
    }),
    workspace.onDidChangeWorkspaceFolders(() => {
      bindWorkspaceProjects();
      hostRuntime.pushHostFrame("workspace", {
        folders: (workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        activeFolder: workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
        kind: "workspace-changed",
      });
    }),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("gode.")) {
        hostRuntime.pushHostFrame("workspace", { kind: "settings-changed" });
      }
    }),
  );

  // ── activate 后：per-folder 最近会话恢复（P1-1.5 host 半；resume 恒带约束面） ──
  void runtimeController
    .restoreWorkspaceSessions()
    .then(() => {
      const folder = listFolders()[0] ?? null;
      // 修复（审查 medium）：pendingChanges 绑定 folder[0] **自己的**会话——恢复
      // 成功即经 trackSession 写入 activeSessions，按 folder 取（activeSession），
      // 不再用 restored.at(-1)：多根 workspace 下那是「最后恢复成功 folder」的
      // 会话，配上 listFolders()[0]（第一个 folder）就错配，ChangesService 的
      // 账本订阅与 revertFiles 的 workspaceRoot/sessionId 全部作用到错误会话/
      // 错误根（撤销、审查功能错乱）。单 folder 时二者恰等，缺陷被掩盖。
      const sessionId = folder
        ? (runtimeController.activeSession(folder) ??
          workspaceSessions.get(folderKey(folder)) ??
          null)
        : null;
      pendingChangesService.setSession(sessionId ?? undefined, folder);
    })
    .catch(() => pendingChangesService.setSession(undefined, null));

  // ── P1-10.2：CLI 未找到 → 呈现安装引导与「重新检测」入口（P0-1 引导语义） ──
  if (!cliInfo) void welcomePage.presentCliMissing();

  // ── M1 编辑器原生功能（移植自 apps/zcodium-vscode features/）：Quick Edit、
  //    Code Action + 诊断修复、终端送入、Git 提交信息/改动审阅、历史会话、上下文加入 ──
  // 一次性文本生成走进程内 ServiceCollection 直调（oneShotText.ts）；「发进对话」走
  // composer-insert host 帧（webview requestComposerTextInsert 预填，P1-5 同通道）。
  setLogSink((line) => diagnostics.log(line));
  const quickEditProvider = createQuickEditContentProvider();
  const quickEditDisposable = workspace.registerTextDocumentContentProvider(
    "gode-quick-edit",
    quickEditProvider,
  );
  const editorWorkspacePath = () =>
    workspace.workspaceFolders?.[0]?.uri.fsPath ?? primaryWorkspacePath() ?? "";

  /**
   * M1「发进对话」：composer-insert host 帧预填 webview composer（P1-5 同通道）。
   * 侧栏 Root 与 full 形态同源，composer 可见可编辑，用户在界面里确认发送；
   * 选区/文件上下文随文本块一起预填，不再有跨源直发隐藏会话的架构断裂。
   */
  const editorPushFrame = (
    kind: "composer-insert" | "session-switch",
    payload: unknown,
  ): void => {
    // composer-insert 是纯 UI 定向内容（composer 预填）：只投给最近活动的对话页，
    // 避免「在页面 A 加入上下文，页面 B 的输入框也被预填」的跨页污染；
    // session-switch 是会话语义（历史会话切换），双页同显是有意设计，保持广播。
    if (kind === "composer-insert") {
      hostRuntime.pushToActiveHostFrame(kind, payload);
    } else {
      hostRuntime.pushHostFrame(kind, payload);
    }
  };
  // 是否已有对话面（编辑器页签/侧栏视图）：命令面共用判定——UI 帧投给最近活动
  // 对话页后，已有面就不再执行 gode.openChat（无条件 openChat 会在"只开着侧栏"
  // 时凭空新建编辑器页签：2026-11-19 右键「加入对话上下文」弹新窗口、
  // 2026-11-08「点加号创建出一个 TAB」均为同一类缺陷）。
  const hasChatSurface = () =>
    chatEditorPanel.activeConnectionId() !== null ||
    hostRuntime.hasConnection(CHAT_VIEW_ID);
  const editorFeatureDisposables = registerEditorCommands({
    getWorkspacePath: editorWorkspacePath,
    currentSessionId: () => {
      const primary = editorWorkspacePath();
      if (!primary) return null;
      return workspaceSessions.get(folderKey(primary)) ?? null;
    },
    pushFrame: editorPushFrame,
    // 修复（审查 medium）：传惰性取值器而非提前调用——装配期 `editorWorkspacePath()`
    // 会把路径固化成字符串快照，workspace folder 增删/切换后 Quick Edit、生成提交
    // 信息恒路由到激活时的旧 workspace。与同调用面 currentSessionId/getWorkspacePath
    // 的惰性闭包行为对齐。
    generateText: createGenerateText(runWithServices, editorWorkspacePath),
    quickEditProvider,
    runWithServices,
    hasChatSurface,
  });
  // FR-B22「最近编辑」追踪接线（审查 medium）：trackRecentEdits 此前全仓从未注册，
  // recentEdits Map 恒空，openEditorsAndRecentEdits 档位的「最近 5 分钟内编辑过的
  // 文件」半边静默失效。注意：buildAutoContext/readAutoContextMode 管线暂无发送路径
  // 消费方（发送动作在 webview，host 无法在发送时附加）——完整接线属跨边界设计决策，
  // 待对齐后落地；追踪先落数据（bounded Map，5 分钟窗口自动清理）。
  context.subscriptions.push(trackRecentEdits());
  const codeActionEntry = createCodeActionEntry(editorPushFrame, hasChatSurface);
  const codeActionDisposable = languages.registerCodeActionsProvider(
    { scheme: "file" },
    new GodeCodeActionProvider(codeActionEntry),
    GodeCodeActionProvider.metadata,
  );
  context.subscriptions.push(
    quickEditDisposable,
    codeActionDisposable,
    ...editorFeatureDisposables,
  );

  return {
    chatPanel,
    chatEditorPanel,
    hostRuntime,
    runtimeController,
    sessionsIndex,
    statusBar,
    diagnostics,
    diffViewer,
    changesService: pendingChangesService,
    welcomePage,
    presentOnboarding: () => welcomePage.presentOnboarding({ cli: cliInfo }),
    // 一次性上手卡：首次打开对话（任一打开入口）自动呈现，之后只在用户主动调
    // gode.onboarding 时出现。globalState 持久化标记，重装/重开窗口不重复打扰。
    presentOnboardingOnce: () => {
      const key = "gode.onboarding.autoPresented";
      if (context.globalState.get<boolean>(key, false)) return;
      writeStateQuietly(context.globalState, key, true, logPersistFailure);
      void welcomePage.presentOnboarding({ cli: cliInfo });
    },
    services,
    async dispose(): Promise<void> {
      chatEditorPanel.dispose();
      runtimeController.dispose();
      hostRuntime.dispose();
      // diff 内容 provider 的注册 Disposable 必须注销（2026-11-10 审查：旧实现
      // void 丢弃后无法注销，违反「注册 Disposable 全量入 subscriptions」约定）。
      diffViewer.dispose();
      await services.dispose();
      statusBar.dispose();
      diagnostics.dispose();
    },
  };
}

// ── 打开/读取向平台方法的路径收口（安全审查 S1 同口径，2026-11-10 审查 A1） ──
// openPatchDiffInEditor 已按 S1 fail-closed，但 showDiff/showTextDocument/
// openFileInEditor 三个兄弟入口漏了：webview 被攻破后可先 showTextDocument 任意
// 文件再经 getActiveEditorSelection 取全文，构成「任意文件读取」链。校验范围 =
// workspace folders ∪ context.additionalDirectories（审批流可能触及附加目录内的
// 文件，不能只收 workspace）；两者皆空时一律拒绝（fail-closed，与 S1 一致）。
// 置于模块级：buildPlatformMethods 本就是模块级函数，只依赖模块级导入。
/** 打开/读取向平台方法的允许根：workspace folders ∪ 附加目录。 */
function allowedReadRoots(): string[] {
  const raw = readGodeSetting("context.additionalDirectories");
  return [
    ...(workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    ...normalizeAdditionalDirectories(Array.isArray(raw) ? raw : []),
  ];
}

/** S1 同口径路径收口：不在任何允许根内即抛参数错误（fail-closed）。 */
function assertPathInsideAllowedRoots(path: string, method: string): void {
  if (!isPathInsideWorkspace(path, allowedReadRoots())) {
    throw new Error(`${method}: 路径不在 workspace/附加目录内，已拒绝`);
  }
}

/** host 端平台方法实现表（webview plat-req 白名单内方法的 VS Code 落地）。 */
function buildPlatformMethods(deps: {
  context: ExtensionContext;
  log: (message: string) => void;
  diffViewer: DiffViewer;
  store: ExtensionStore;
  statusBar: StatusBar;
  sessionsIndex: SessionsIndexBridge;
  runtimeController: () => RuntimeController | undefined;
  /** chat 路径 → 工作区根解析兜底的 Uri（编辑器直开路由）。 */
  resolveWorkspaceUri: (path: string) => Uri;
  /** 原生双栏 diff（聊天卡片「审查」）；装配顺序晚于本表，闭包延迟解引用。 */
  diffOpener: () => ChangesDiffOpener | undefined;
  /** pending-changes 追踪服务（会话通知直传）；装配顺序晚于本表，闭包延迟解引用。 */
  changesService: () => ChangesService | undefined;
  primaryFolder: () => string | undefined;
  /** per-folder 最近会话键表（P1-1.1 降级列表数据源；M18）。 */
  latestSessionIdByFolder: () => Record<string, string | undefined>;
  /** exportLogs 聚合源（§7.10）：输出通道内存镜像快照读取面（Diagnostics 持有）。 */
  diagnosticsSnapshot: () => string[];
  /** MCP 本机目录读写（P1-8）：进程内 IMcpSyncService 懒解引用（装配完成前不取）。 */
  mcpSyncService: () => IMcpSyncService;
}): Record<string, PlatformMethodHandler> {
  const {
    context,
    diffViewer,
    store,
    statusBar,
    sessionsIndex,
    resolveWorkspaceUri,
    diffOpener,
  } = deps;
  const deviceIdKey = "gode.deviceId";
  const getDeviceId = (): string => {
    const existing = context.globalState.get<string>(deviceIdKey);
    if (existing) return existing;
    const id = randomUUID();
    writeStateQuietly(context.globalState, deviceIdKey, id, deps.log);
    return id;
  };

  return {
    // 文件/目录选择（QuickPick / showOpenDialog）。
    selectDirectory: async () => {
      const uris = await window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
      });
      return uris?.[0]?.fsPath ?? null;
    },
    selectDirectories: async () => {
      const uris = await window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: true,
      });
      return (uris ?? []).map((uri) => uri.fsPath);
    },
    selectFile: async () => {
      const uris = await window.showOpenDialog({
        canSelectFolders: false,
        canSelectFiles: true,
        canSelectMany: false,
      });
      return uris?.[0]?.fsPath ?? null;
    },
    selectFiles: async () => {
      const uris = await window.showOpenDialog({
        canSelectFolders: false,
        canSelectFiles: true,
        canSelectMany: true,
      });
      return (uris ?? []).map((uri) => uri.fsPath);
    },
    // 打开/跳转。
    openExternal: async (args) => {
      const url = args[0];
      if (typeof url !== "string")
        throw new Error("openExternal: url 必须为字符串");
      const parsed = Uri.parse(url);
      // scheme 白名单：杜绝 webview 侧借 openExternal 触发任意 scheme（command:/javascript: 等）。
      // file: 已移除（2026-11-10 审查 A3）：macOS LaunchServices / Windows ShellExecute
      // 会把 file 指向的可执行文件/脚本交给 OS 直接打开执行，等同任意本机程序执行面。
      // 打开目录走 openInFileManager；打开文件走 showTextDocument（有路径收口）。
      if (
        ![
          "http",
          "https",
          "mailto",
          "vscode",
          "vscode-insiders",
        ].includes(parsed.scheme)
      ) {
        throw new Error(`openExternal: 不支持的 scheme「${parsed.scheme}」`);
      }
      await env.openExternal(parsed);
    },
    openInFileManager: async (args) => {
      const path = args[0];
      if (typeof path !== "string")
        throw new Error("openInFileManager: path 必须为字符串");
      // stable API 无 revealIfVisible 选项：打开文件所在目录。
      await env.openExternal(Uri.file(path));
      return { success: true };
    },
    openExternalFile: async () => ({
      success: false,
      error: "由 VS Code 打开文件语义承担",
    }),
    openFeedback: async () => {
      await env.openExternal(Uri.parse("https://zcode.dev/feedback"));
    },
    openCommunity: async () => {
      await env.openExternal(Uri.parse("https://zcode.dev/community"));
    },
    canOpenCommunity: async () => true,
    // 编辑器集成。
    showDiff: async (args) => {
      const path = args[0];
      const proposed = typeof args[1] === "string" ? args[1] : undefined;
      if (typeof path !== "string")
        throw new Error("showDiff: path 必须为字符串");
      // 安全审查 S1 同口径（见 allowedReadRoots）：webview 可达的文件打开面 fail-closed。
      assertPathInsideAllowedRoots(path, "showDiff");
      // requestId 用随机 UUID：旧实现 plat-${Date.now()} 在同毫秒两次 showDiff 时
      // 会互相覆盖 provider 内容与 openTabs 映射。
      return diffViewer.open(randomUUID(), path, proposed);
    },
    showTextDocument: async (args) => {
      const path = args[0];
      if (typeof path !== "string")
        throw new Error("showTextDocument: path 必须为字符串");
      // 安全审查 S1 同口径（见 allowedReadRoots）。
      assertPathInsideAllowedRoots(path, "showTextDocument");
      await window.showTextDocument(Uri.file(path), { preview: true });
      return true;
    },
    // code viewer 打开意图 → 宿主编辑器（webview 侧宽度过窄时的编辑器直开路由）。
    openFileInEditor: async (args) => {
      const path = args[0];
      if (typeof path !== "string")
        throw new Error("openFileInEditor: path 必须为字符串");
      // 安全审查 S1 同口径（见 allowedReadRoots）：先按既有语义解析相对路径再校验。
      assertPathInsideAllowedRoots(resolveWorkspaceUri(path).fsPath, "openFileInEditor");
      await commands.executeCommand("vscode.open", resolveWorkspaceUri(path), {
        preview: true,
      });
      return true;
    },
    openPatchDiffInEditor: async (args) => {
      const request = args[0] as
        | {
            resolvedPath?: unknown;
            patches?: unknown;
          }
        | undefined;
      const resolvedPath =
        typeof request?.resolvedPath === "string" ? request.resolvedPath : undefined;
      if (!resolvedPath || !Array.isArray(request?.patches))
        throw new Error("openPatchDiffInEditor: resolvedPath/patches 必须提供");
      // 安全审查 S1：webview 传任意路径 = 任意文件读取 oracle（文件内容进 diff
      // 面板）。路径必须落在 workspace folder 内（fail-closed：无工作区一律拒绝）。
      const folders = (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
      if (!isPathInsideWorkspace(resolvedPath, folders)) {
        throw new Error("openPatchDiffInEditor: resolvedPath 不在 workspace 内，已拒绝");
      }
      // 安全审查 S4：patches 形状宽松解析，畸形输入报参数错误而非未捕获异常。
      const patches = parsePatchHunks(request.patches);
      if (patches === null) {
        throw new Error("openPatchDiffInEditor: patches 形状非法（须为 hunk 数组）");
      }
      const opener = diffOpener();
      if (!opener) throw new Error("openPatchDiffInEditor: diffOpener 未就绪");
      // 复用 pendingChanges 的原生双栏 diff（zcode-before 反向应用管线）。
      await opener.openPendingDiff({ resolvedPath, patches });
      return true;
    },
    revealWorkspace: async () => {
      await commands.executeCommand("workbench.view.explorer");
      return true;
    },
    // 诊断/通知/设备。
    // exportLogs 聚合口径（架构 §7.10）：导出真实诊断面——输出通道内存镜像
    // （Diagnostics 环形缓冲）；为空时如实标注「（无记录）」。
    exportLogs: async () => {
      const logsDir = join(context.globalStorageUri.fsPath, "logs");
      await mkdir(logsDir, { recursive: true });
      const content = buildDiagnosticsExportContent({
        diagnosticsLines: deps.diagnosticsSnapshot(),
      });
      const tempPath = join(logsDir, `gode-${Date.now()}.log`);
      await writeFile(tempPath, content, "utf8");
      await window.showTextDocument(Uri.file(tempPath), { preview: true });
      return { success: true, path: tempPath };
    },
    showTaskNotification: async (args) => {
      const payload = args[0] as { title?: string; body?: string } | undefined;
      const choice = await window.showInformationMessage(
        payload?.title ?? "Gode",
        "打开",
      );
      if (choice === "打开")
        await commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
    },
    getDeviceId: async () => getDeviceId(),
    activateOrSetWorkspace: async (args) => {
      // 多根工作区聚焦对应 folder（P1-2 的 host 半；完整切换在 T06）。
      const path = args[0];
      const folder = (workspace.workspaceFolders ?? []).find(
        (f) => f.uri.fsPath === path,
      );
      return { activated: folder !== undefined };
    },
    openDataRootImport: async () => {
      void window.showInformationMessage(
        "数据目录导入：请使用桌面端完成（插件侧无需迁移）",
      );
    },
    getSystemLocale: async () => env.language,
    // MCP 本机目录（P1-8）：委托进程内 IMcpSyncService（createLocalServices 装配，
    // 与桌面 host 同一套目录读写实现，读 ~/.zcodium/cli/config.json 与 .agents/mcp.json）。
    // Bug 修复依据：此前是硬编码空占位（load 恒 []、save 恒失败）——设置页 mcpStore
    // 对本地 workspace 走 platform 路径读写，读出空列表 + 写入必败；而
    // addScopedMcpServer 是先落盘后乐观更新，落盘失败只留 warn，于是「刚加的 server
    // 看似存在，一点刷新重读目录就消失」，表现为 MCP 无法添加、刷新后列表回退。
    loadMcpFromUserDirectory: async (args) => {
      const payload = (args[0] ?? {}) as { workspacePath?: string };
      const result = await deps
        .mcpSyncService()
        .loadMcpFromUserDirectory(
          payload.workspacePath ? { workspacePath: payload.workspacePath } : {},
        );
      return { servers: result.servers };
    },
    saveMcpToUserDirectory: async (args) => {
      try {
        await deps
          .mcpSyncService()
          .saveMcpToUserDirectory(args[0] as SaveCliMcpToUserDirectoryRequest);
        return { success: true };
      } catch (error) {
        deps.log(`[mcp] saveMcpToUserDirectory 失败：${String(error)}`);
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    migrateLegacyCommonMcp: async () => {
      // 桌面遗留 common MCP 迁移是 Electron main 能力（读桌面 localStorage 导出物）；
      // 插件宿主没有该数据源，如实返回空集（与桌面端无遗留数据时同形，保持幂等）。
      return { servers: {}, totalCount: 0, importedCount: 0, skippedCount: 0 };
    },
    // 拉取模型（modelhub）：webview 直连渠道会被 CORS 拦 + 密钥面收口，host Node 侧
    // 唯一实现承担（spec: modelhub-fetch-models §2 VS Code 传输）。
    modelhubFetchModels: createModelhubFetchModelsMethod(),
    // 同步面（未读投影归 webview 本地，P0-9：host 不再写 __unread__ 键槽）。
    syncWindowUnreadCount: async () => undefined,
    syncWindowTabs: async () => undefined,
    syncActiveTaskSession: async () => undefined,
    registerOAuthState: async () => undefined,
    // saveFile（白名单方法的真实落地面，此前缺失 → 调用恒 "method not allowed"）：
    // webview 传 dataB64（ArrayBuffer 过 postMessage 的 base64 形态）或 sourceUrl（host 侧拉取），
    // 弹 VS Code 保存对话框后写盘；两者皆缺时返回可读错误（数据面由附件上传链路承担）。
    saveFile: async (args) => {
      const payload = args[0] as
        | { dataB64?: string; sourceUrl?: string; suggestedName?: string }
        | undefined;
      const suggested =
        typeof payload?.suggestedName === "string" &&
        payload.suggestedName.trim().length > 0
          ? basename(payload.suggestedName.trim())
          : "download";
      const target = await window.showSaveDialog({
        defaultUri: Uri.file(suggested),
      });
      if (!target) return { success: false, canceled: true };
      let bytes: Uint8Array;
      if (typeof payload?.dataB64 === "string" && payload.dataB64.length > 0) {
        bytes = new Uint8Array(Buffer.from(payload.dataB64, "base64"));
      } else if (
        typeof payload?.sourceUrl === "string" &&
        payload.sourceUrl.length > 0
      ) {
        // 增量审查 X5：scheme 白名单（SAVE_FILE_SOURCE_SCHEMES 注释）。
        let sourceScheme = "";
        try {
          sourceScheme = new URL(payload.sourceUrl).protocol.replace(":", "");
        } catch {
          throw new Error("saveFile: sourceUrl 不是合法 URL");
        }
        if (!SAVE_FILE_SOURCE_SCHEMES.includes(sourceScheme)) {
          throw new Error(
            `saveFile: sourceUrl scheme「${sourceScheme}」不支持（仅 ${SAVE_FILE_SOURCE_SCHEMES.join("/")}）`,
          );
        }
        const res = await fetch(payload.sourceUrl);
        if (!res.ok)
          return {
            success: false,
            error: `saveFile: sourceUrl 拉取失败（HTTP ${res.status}）`,
          };
        bytes = new Uint8Array(await res.arrayBuffer());
      } else {
        return {
          success: false,
          error: "saveFile: 缺少 dataB64/sourceUrl（数据面由附件上传链路承担）",
        };
      }
      await writeFile(target.fsPath, bytes);
      return { success: true, path: target.fsPath };
    },
    // 附件（审批/引用场景的临时文本文件，落 globalStorage/tmp）。
    createTempTextAttachment: async (args) => {
      const payload = args[0] as
        | { text: string; filename?: string }
        | undefined;
      // filename 收敛为 basename：杜绝 webview 侧借路径分隔符写穿 tmp 目录（path traversal）。
      const filename = basename(
        payload?.filename ?? `attachment-${Date.now()}.txt`,
      );
      if (!filename || filename === "." || filename === "..") {
        throw new Error("createTempTextAttachment: filename 非法");
      }
      // 增量审查 X5：text 收敛为 string 并设上限（TEMP_TEXT_ATTACHMENT_LIMIT_BYTES
      // 注释）；非 string 一律拒绝而非静默序列化。
      const text = payload?.text;
      if (text !== undefined && typeof text !== "string") {
        throw new Error("createTempTextAttachment: text 必须为字符串");
      }
      const content = text ?? "";
      if (Buffer.byteLength(content, "utf8") > TEMP_TEXT_ATTACHMENT_LIMIT_BYTES) {
        throw new Error(
          `createTempTextAttachment: 文本超过 ${TEMP_TEXT_ATTACHMENT_LIMIT_BYTES} 字节上限`,
        );
      }
      const dir = join(context.globalStorageUri.fsPath, "tmp");
      await mkdir(dir, { recursive: true });
      const localPath = join(dir, filename);
      await writeFile(localPath, content, "utf8");
      return {
        filename,
        localPath,
        mimeType: "text/plain" as const,
        sizeBytes: Buffer.byteLength(content, "utf8"),
      };
    },
    // 资源管理器拖拽 URI 解析（spec: composer-explorer-file-drop）；vscode/fs 接线在
    // fileDropPlatformMethod.ts，container 只保留装配入口（max-file-lines 门禁）。
    resolveFileDropPaths: createResolveFileDropPathsMethod(),
    // ── 会话/编排接线（T02/T06：host 侧先行定义，组3/4 消费） ──
    /** 会话创建上报：写穿透 per-folder 键空间（P1-1.5），下次 activate 可恢复。 */
    notifySessionCreated: async (args) => {
      const sessionId = args[0];
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new Error("notifySessionCreated: sessionId 必须为非空字符串");
      }
      const folder =
        typeof args[1] === "string" && args[1].trim()
          ? args[1]
          : deps.primaryFolder();
      if (!folder)
        throw new Error("notifySessionCreated: 无 workspace folder 可归属");
      deps.runtimeController()?.setActiveSession(folder, sessionId);
      // pending-changes 会话直传（共享 ext host 多窗口下唯一可靠的会话发现源）。
      deps.changesService()?.setSession(sessionId, folder);
      return { folder: folderKey(folder), sessionId };
    },
    /** 会话删除上报：反查持有该会话的 folder 并清键。 */
    notifySessionDeleted: async (args) => {
      const sessionId = args[0];
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new Error("notifySessionDeleted: sessionId 必须为非空字符串");
      }
      const folders = store.findFoldersBySessionId(sessionId);
      for (const folder of folders) {
        store.setSessionId(folder, undefined);
        deps.runtimeController()?.setActiveSession(folder, undefined);
      }
      deps.changesService()?.setSession(undefined, null);
      return { sessionId, folders };
    },
    /** 审批角标上报面（P0-9：数据源尽力面，缺上报时状态栏保持状态机部分）。 */
    reportPendingApprovals: async (args) => {
      const raw = args[0];
      const count =
        typeof raw === "number" && Number.isFinite(raw)
          ? Math.max(0, Math.trunc(raw))
          : 0;
      statusBar.setPendingApprovals(count);
      return { count };
    },
    /** 「本次会话允许」settings 写回（P0-8 写回面）：code.permissions.allowlist。 */
    appendSessionAllowlist: async (args) => {
      const toolName = args[0];
      if (typeof toolName !== "string" || !toolName.trim()) {
        throw new Error("appendSessionAllowlist: toolName 必须为非空字符串");
      }
      const rule = sessionAllowlistRule(toolName, args[1]);
      const existing = readGodeSetting("permissions.allowlist");
      const rules = mergeAllowlistRules(
        Array.isArray(existing) ? existing : [],
        [rule],
      );
      await writeGodeSetting("permissions.allowlist", rules);
      deps.log(`[permissions] 会话允许写回：${rule}（workspace scope）`);
      return {
        rule,
        rules,
        requiresSessionRebuild: true,
        message: "允许规则已写入设置，改动后需重建会话生效",
      };
    },
    /** 权限规则整体写回（kind=allowlist|denylist）。 */
    updatePermissionRules: async (args) => {
      const kind = args[0];
      if (kind !== "allowlist" && kind !== "denylist") {
        throw new Error(
          "updatePermissionRules: kind 必须为 allowlist|denylist",
        );
      }
      const rules = normalizeToolRules(Array.isArray(args[1]) ? args[1] : []);
      await writeGodeSetting(
        kind === "allowlist" ? "permissions.allowlist" : "permissions.denylist",
        rules,
      );
      deps.log(
        `[permissions] ${kind} 写回：${rules.length} 条（workspace scope）`,
      );
      return {
        kind,
        rules,
        requiresSessionRebuild: true,
        message: "权限规则已写入设置，改动后需重建会话生效",
      };
    },
    /** MCP servers 写回。PRD 降级口径：运行中不可动态增删，仅落 settings + 提示重建。 */
    updateMcpServers: async (args) => {
      const servers = normalizeMcpServersForSettings(
        Array.isArray(args[0]) ? args[0] : [],
      );
      await writeGodeSetting("mcp.servers", servers);
      deps.log(
        `[mcp] servers 写回：${servers.length} 个（改动后需重建会话生效）`,
      );
      return {
        count: servers.length,
        requiresSessionRebuild: true,
        message: "MCP 配置已写入设置；运行中不可动态增删，改动后需重建会话生效",
      };
    },
    /** 附加目录写回（协议上限 256）。 */
    updateAdditionalDirectories: async (args) => {
      const directories = normalizeAdditionalDirectories(
        Array.isArray(args[0]) ? args[0] : [],
      );
      await writeGodeSetting("context.additionalDirectories", directories);
      deps.log(`[context] 附加目录写回：${directories.length} 个`);
      return {
        directories,
        requiresSessionRebuild: true,
        message: "附加目录已写入设置，改动后需重建会话生效",
      };
    },
    /** 活动编辑器选区（@-引用/上下文注入面）。 */
    getActiveEditorSelection: async () => {
      // 不做路径收口（2026-11-10 审查 A1 结论）：本方法镜像用户自己打开/选中的编辑器，
      // 与用户复制粘贴同权；webview 无法自行定位编辑器——showTextDocument/showDiff/
      // openFileInEditor 已收口，「打开任意文件再取选区」的链路已断。强行限定
      // workspace 内会误伤「用户主动引用 workspace 外文件」的合法用法。
      const editor = window.activeTextEditor;
      if (!editor) return null;
      const { start, end, isEmpty } = editor.selection;
      return {
        path: editor.document.uri.fsPath,
        startLine: start.line,
        startCharacter: start.character,
        endLine: end.line,
        endCharacter: end.character,
        isEmpty,
        text: isEmpty ? "" : editor.document.getText(editor.selection),
      };
    },
    /** workspace 指令文件一次性导入（组4）：读 GODE.md / CLAUDE.md（每 folder 取首个命中）。 */
    importWorkspaceInstructions: async () => {
      const files: Array<{
        folder: string;
        name: string;
        path: string;
        content: string;
        sizeBytes: number;
        truncated: boolean;
      }> = [];
      for (const folder of workspace.workspaceFolders ?? []) {
        for (const name of ["GODE.md", "CLAUDE.md"]) {
          const uri = Uri.joinPath(folder.uri, name);
          try {
            const bytes = await workspace.fs.readFile(uri);
            const truncated = bytes.length > INSTRUCTION_IMPORT_LIMIT_BYTES;
            const slice = truncated
              ? bytes.subarray(0, INSTRUCTION_IMPORT_LIMIT_BYTES)
              : bytes;
            files.push({
              folder: folder.uri.fsPath,
              name,
              path: uri.fsPath,
              content: new TextDecoder().decode(slice),
              sizeBytes: bytes.length,
              truncated,
            });
            break; // GODE.md 优先，命中即止
          } catch {
            // 文件不存在：尝试下一个候选名。
          }
        }
      }
      return { files };
    },
    /** 多根 QuickPick（P1-2 host 半；经 SessionsIndexBridge，单 folder 直接命中）。 */
    pickWorkspaceFolder: async () => sessionsIndex.pickWorkspaceFolder(),
    /** per-folder 最近会话键表（P1-1.1 降级列表数据源；M18 修复：原生产装配恒为空）。 */
    getLatestSessionIdByFolder: async () => deps.latestSessionIdByFolder(),
    /** 设置读面（T08/T12 面板 CRUD 的 R）：归一化后的 code.* 可编辑快照（只读投影）。 */
    getWorkspaceSettings: async () =>
      normalizeSettingsSnapshot(readHostSettingsSnapshot()),
  };
}

/** 命令注册（extension.ts 调用；实现体在 src/commands/hostCommands.ts）。 */
export function registerCommands(container: Container): Disposable[] {
  return registerHostCommands({
    chatEditorPanel: container.chatEditorPanel,
    hostRuntime: container.hostRuntime,
    diagnostics: container.diagnostics,
    sessionsIndex: container.sessionsIndex,
    agentService: container.services.services.get(IZCodeAgentService),
    // P1-10.2：3 步上手卡命令面（Gode: 上手引导）；CLI 实况由容器闭包读取。
    presentOnboarding: () => container.presentOnboarding(),
    // 首次打开对话自动呈现上手卡（一次性；presentOnboardingOnce 自带标记）。
    firstOpen: () => container.presentOnboardingOnce(),
  });
}
