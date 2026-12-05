import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import type { WorkspaceLeaf } from "obsidian";
import { DEFAULT_SETTINGS } from "../src/domain/types";
import type { HcTerminalLaunch, HerdrCoordinator } from "../src/services/herdr-coordinator";
import { PtySession, type PtySpawnOptions } from "../src/terminal/pty-host";
import { HerdrTerminalView } from "../src/ui/terminal-view";

function launch(address: string): HcTerminalLaunch {
  return { hcAddress: address, command: "hc", args: ["attach", address], cwd: process.cwd(), env: {} };
}

function terminalView(t: TestContext, resolve: () => Promise<HcTerminalLaunch | null>) {
  const exits: PtySpawnOptions["onExit"][] = [];
  const driver = PtySession.prototype as unknown as { start(options: PtySpawnOptions): void };
  t.mock.method(driver, "start", (options: PtySpawnOptions) => exits.push(options.onExit));
  const running = t.mock.method(PtySession.prototype, "isRunning", () => true);
  const coordinator = {
    isHcRuntime: () => true,
    ensureBridgeReady: async () => {},
    resolveHcTerminalForProfile: resolve,
    resolveSpawnCommandForProfile: () => ({ command: "shell", args: [], cwd: process.cwd(), env: {} }),
    getState: () => ({ snapshot: null }),
    refreshAll: async () => {},
  };
  const view = new HerdrTerminalView({} as WorkspaceLeaf, coordinator as unknown as HerdrCoordinator, () => DEFAULT_SETTINGS);
  // Mount just the host: no renderer or actual process is needed for the leaf lifecycle.
  const host = view as unknown as { xtermMountEl: HTMLElement; startPtyForSelectedProfile(): Promise<void> };
  host.xtermMountEl = view.contentEl;
  t.after(() => view.onClose());
  return { view, start: () => host.startPtyForSelectedProfile(), exits, running };
}

it("reports the resolved address of the current attach, not a pending launch or the previous PTY", async (t) => {
  const beganResolving = Promise.withResolvers<void>();
  const older = Promise.withResolvers<HcTerminalLaunch>();
  let resolve = async () => launch("t1");
  const { view, start, exits } = terminalView(t, () => resolve());
  await start();
  assert.equal(view.getAttachedHcAddress(), "t1");

  resolve = () => { beganResolving.resolve(); return older.promise; };
  const restarting = start();
  await beganResolving.promise;
  assert.equal(view.getAttachedHcAddress(), null, "the former viewer is already detached");

  resolve = async () => launch("t3");
  await start();
  older.resolve(launch("t2"));
  await restarting;
  exits[0](0, null);
  assert.equal(view.getAttachedHcAddress(), "t3", "late resolution or exit cannot replace the current attachment");
  exits[1](null, "SIGTERM");
  assert.equal(view.getAttachedHcAddress(), null, "even a signal exit clears the attachment");
});

it("does not report a refused PTY, a plain shell, or a closed leaf as an hc attachment", async (t) => {
  let target: HcTerminalLaunch | null = launch("t7");
  const { view, start, running } = terminalView(t, async () => target);
  running.mock.mockImplementation(() => false);
  await start();
  assert.equal(view.getAttachedHcAddress(), null);

  target = null;
  running.mock.mockImplementation(() => true);
  await start();
  assert.equal(view.getAttachedHcAddress(), null);

  target = launch("t8");
  await start();
  assert.equal(view.getAttachedHcAddress(), "t8");
  await view.onClose();
  assert.equal(view.getAttachedHcAddress(), null);
});
