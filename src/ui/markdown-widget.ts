import { MarkdownRenderChild, Notice } from "obsidian";
import type { HerdrCoordinator } from "../services/herdr-coordinator";
import { resolveScopedAgent } from "./dashboard/types";
import { confirmAction } from "./modals";

interface ParsedHerdrBlock {
  session?: string;
  agent?: string;
  prompt?: string;
  command?: string;
  title?: string;
}

function parseBlockConfig(source: string): ParsedHerdrBlock {
  const cfg: ParsedHerdrBlock = {};
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key === "session") {
      cfg.session = val;
    } else if (key === "agent") {
      cfg.agent = val;
    } else if (key === "prompt") {
      cfg.prompt = val;
    } else if (key === "command") {
      cfg.command = val;
    } else if (key === "title") {
      cfg.title = val;
    }
  }
  return cfg;
}

export class HerdrCodeblockWidget extends MarkdownRenderChild {
  private readonly source: string;
  private readonly coordinator: HerdrCoordinator;
  private readonly openMissionControl: () => Promise<void>;
  private readonly openTerminal: (sessionName?: string, agentTarget?: string) => Promise<void>;
  private readonly runInTerminal?: (
    commandText: string,
    sessionName?: string
  ) => Promise<void>;
  private unsub: (() => void) | null = null;

  constructor(options: {
    containerEl: HTMLElement;
    source: string;
    coordinator: HerdrCoordinator;
    openMissionControl: () => Promise<void>;
    openTerminal: (sessionName?: string, agentTarget?: string) => Promise<void>;
    runInTerminal?: (commandText: string, sessionName?: string) => Promise<void>;
  }) {
    super(options.containerEl);
    this.source = options.source;
    this.coordinator = options.coordinator;
    this.openMissionControl = options.openMissionControl;
    this.openTerminal = options.openTerminal;
    this.runInTerminal = options.runInTerminal;
  }

  onload(): void {
    this.render();
    this.unsub = this.coordinator.onChange(() => {
      this.render();
    });
  }

  onunload(): void {
    this.unsub?.();
    this.unsub = null;
    this.containerEl.empty();
  }

  private render(): void {
    const el = this.containerEl;
    el.empty();
    el.addClass("herdr-root", "herdr-embed-card");

    const cfg = parseBlockConfig(this.source);
    const state = this.coordinator.getState();
    const hc = state.runtime === "hc";
    const matchesActiveSession = !cfg.session?.trim() || cfg.session.trim() === state.activeSessionName;
    const snap = state.snapshot;
    const agents = hc && !matchesActiveSession ? [] : snap?.agents ?? [];
    const nativeAgent = hc && cfg.agent ? resolveScopedAgent(agents, cfg.agent) : undefined;
    const attachTarget = nativeAgent?.pane_id ??
      (hc && cfg.agent && snap?.panes.some((pane) => pane.pane_id === cfg.agent) ? cfg.agent : undefined);

    const header = el.createDiv({ cls: "herdr-card-header" });
    header.createSpan({
      cls: "herdr-card-title",
      text: cfg.title || `${hc ? "herdr-core" : "Herdr"} runtime (${cfg.session || state.activeSessionName})`,
    });
    header.createSpan({
      cls: `herdr-status-pill ${state.serverRunning ? "herdr-status-working" : "herdr-status-idle"}`,
      text: hc && !matchesActiveSession ? "Outside vault session" : state.serverRunning
        ? `${agents.length} ${agents.length === 1 ? "agent" : "agents"} live`
        : state.usingOfflinePreview
          ? "Preview"
          : "Stopped",
    });

    if (agents.length > 0) {
      const strip = el.createDiv({ cls: "herdr-embed-agents" });
      for (const ag of agents.slice(0, 6)) {
        const badge = strip.createDiv({ cls: "herdr-embed-agent-chip" });
        badge.createSpan({
          text: ag.display_agent || ag.name || ag.agent || ag.pane_id,
        });
        badge.createSpan({
          cls: `herdr-status-pill herdr-status-${ag.agent_status}`,
          text: ag.agent_status,
        });
      }
    }

    if (cfg.prompt || cfg.command) {
      el.createDiv({
        cls: "herdr-muted-copy",
        text: cfg.prompt ? `Task prompt: ${cfg.prompt}` : `Command: ${cfg.command}`,
      });
    }

    if (hc && !matchesActiveSession) {
      el.createDiv({
        cls: "herdr-muted-copy",
        text: "herdr-core actions are limited to this vault's configured session.",
      });
    } else if (hc && cfg.command) {
      el.createDiv({
        cls: "herdr-muted-copy",
        text: "Running commands from a note requires legacy Herdr.",
      });
    }

    const actions = el.createDiv({ cls: "herdr-action-row" });

    if (!hc || matchesActiveSession) {
      const termBtn = actions.createEl("button", {
        text: hc && cfg.agent ? "Attach in terminal" : "Open terminal",
        cls: "mod-cta herdr-btn-compact",
      });
      termBtn.disabled = hc && Boolean(cfg.agent) && !attachTarget;
      termBtn.addEventListener("click", () => {
        void this.openTerminal(hc ? cfg.session?.trim() : cfg.session, attachTarget).catch((err: unknown) => {
          new Notice(err instanceof Error ? err.message : String(err));
        });
      });
    }

    const dashBtn = actions.createEl("button", {
      text: "Mission Control",
      cls: "herdr-btn-compact",
    });
    dashBtn.addEventListener("click", () => {
      void this.openMissionControl();
    });

    if (cfg.prompt && cfg.agent && (!hc || matchesActiveSession)) {
      const runBtn = actions.createEl("button", {
        text: `Prompt ${cfg.agent}`,
        cls: "herdr-btn-compact",
        attr: { type: "button" },
      });
      runBtn.disabled = !state.serverRunning || (hc && !nativeAgent);
      runBtn.addEventListener("click", () => {
        const agentName = cfg.agent as string;
        const promptText = cfg.prompt as string;
        void confirmAction(this.coordinator.app, {
          title: `Send prompt to '${agentName}'?`,
          body: `Send the following prompt from this note to live agent '${agentName}':\n\n${promptText}`,
          confirmText: "Send prompt",
        })
          .then((ok) => {
            if (!ok) {
              return;
            }
            const current = this.coordinator.getState();
            if (current.runtime !== state.runtime || (hc && current.activeSessionName !== state.activeSessionName)) {
              throw new Error("The runtime or vault session changed. Review the target before sending.");
            }
            return this.coordinator.promptAgent(nativeAgent?.pane_id || agentName, promptText).then(() => {
              new Notice(`Sent playbook prompt to '${agentName}'.`);
            });
          })
          .catch((err: unknown) => {
            new Notice(err instanceof Error ? err.message : String(err));
          });
      });
    }

    if (cfg.command && !hc) {
      const cmdBtn = actions.createEl("button", {
        text: "Run command",
        cls: "herdr-btn-compact",
        attr: { type: "button" },
      });
      cmdBtn.addEventListener("click", () => {
        const commandText = cfg.command as string;
        const targetSession = cfg.session?.trim() || state.activeSessionName;
        const targetPaneId =
          matchesActiveSession && state.serverRunning && snap
            ? snap.focused_pane_id || snap.panes[0]?.pane_id
            : undefined;
        const targetDesc = targetPaneId
          ? `pane '${targetPaneId}' in session '${targetSession}'`
          : `a new terminal in session '${targetSession}'`;
        void confirmAction(this.coordinator.app, {
          title: "Run command from note?",
          body: `Execute the following command in ${targetDesc}:\n\n${commandText}`,
          confirmText: "Run command",
          danger: true,
        })
          .then((ok) => {
            if (!ok) {
              return;
            }
            if (this.coordinator.isHcRuntime()) {
              throw new Error("Running commands from a note requires legacy Herdr.");
            }
            if (targetPaneId) {
              return this.coordinator
                .sendPaneText(targetPaneId, `${commandText}\n`)
                .then(() => {
                  new Notice(`Sent command to Herdr pane '${targetPaneId}'.`);
                });
            }
            if (this.runInTerminal) {
              return this.runInTerminal(commandText, cfg.session);
            }
            return this.openTerminal(cfg.session);
          })
          .catch((err: unknown) => {
            new Notice(err instanceof Error ? err.message : String(err));
          });
      });
    }
  }
}
