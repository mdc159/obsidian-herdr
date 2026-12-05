import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { clearTimeout, setTimeout } from "node:timers";
import { SUPPORTED_AGENT_RUNTIMES } from "../domain/types";

const GENERATION = 1;
const RPC_TIMEOUT_MS = 15_000;
// The core can hold a send behind a draft for 60 seconds by default, then
// still needs time for the quiet pause, paste and submit. Never retry a send.
const SEND_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 3_000;
const MAX_REPLY_LENGTH = 32 * 1024 * 1024;
const SCOPE_LABEL = "obsidian-mission-control.scope";
const AGENT_LABEL = "obsidian-mission-control.agent";
const AGENTS = new Set(SUPPORTED_AGENT_RUNTIMES.map(({ id }) => id));
const WIN = process.platform === "win32";

export interface HcTerminal {
  address: string;
  argv: string[];
  cwd: string;
  labels: Record<string, string>;
  state: string;
  name?: string | null;
  title?: string;
  turn?: number;
  created_ms?: number;
  status_ms?: number | null;
  finished_ms?: number | null;
  foreground?: { argv: string[]; cwd: string; name: string; pid: number } | null;
  status?: {
    state: string;
    app?: string;
    kind?: string | null;
    msg?: string;
    title?: string;
    progress?: number | null;
  } | null;
}

type Hello = { version: string; generation: number };
type Params = Record<string, unknown>;
type Request = { method: string; params: Params };

const HC_VERSION = /^hc\s+(\d+\.\d+\.\d+[^\s]*)\s*$/;

function executable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!WIN) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isHcExecutable(file: string): boolean {
  if (!path.isAbsolute(file) || (WIN && path.extname(file).toLowerCase() !== ".exe") || !executable(file)) {
    return false;
  }
  try {
    const output = execFileSync(file, ["--version"], {
      encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    return HC_VERSION.test(output.trim());
  } catch {
    return false;
  }
}

export function resolveHcBinary(configured?: string): string | null {
  const home = os.homedir();
  const value = configured?.trim();
  if (value) {
    const candidate = /^~[/\\]/.test(value) ? path.join(home, value.slice(2)) : value;
    return isHcExecutable(candidate) ? path.normalize(candidate) : null;
  }

  const dirs = [
    ...(process.env.PATH || "").split(path.delimiter),
    path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin"),
  ];
  if (WIN) {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    dirs.push(path.join(local, "Programs", "herdr-core"));
  } else {
    dirs.push("/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin");
  }
  // `hc` can belong to another program. Prefer the official installer's own name.
  const names = WIN ? ["herdr-core.exe", "hc.exe"] : ["herdr-core", "hc"];
  for (const name of names) {
    for (const rawDir of dirs) {
      const dir = WIN ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir;
      if (!path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, name);
      if (isHcExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function canonical(file: string): string {
  const absolute = path.resolve(file);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function scopeFor(vault: string, session: string): string {
  return createHash("sha256").update(JSON.stringify([WIN ? vault.toLowerCase() : vault, session.trim()])).digest("hex");
}

function localAddress(id: string): boolean {
  // Remote addresses are prefixed by their machine alias. Never resolve names.
  return /^t[0-9a-z]+$/.test(id);
}

function terminalParams(id: string): { terminal: string } {
  if (!localAddress(id)) throw new Error("Expected a local HC terminal address");
  return { terminal: id };
}

function pathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function agentId(value?: string): string | undefined {
  if (!value) return undefined;
  const key = value.trim().toLowerCase();
  if (AGENTS.has(key)) return key;
  if (key === "claude code" || key === "claude-code") return "claude";
  if (key === "cursor-agent") return "cursor";
  return undefined;
}

function executableAgent(argv?: string[]): string | undefined {
  const exe = argv?.[0]?.split(/[/\\]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "");
  return agentId(exe);
}

export function hcAgentKind(term: HcTerminal): string | undefined {
  return agentId(term.labels[AGENT_LABEL]) ?? agentId(term.status?.app)
    ?? executableAgent(term.foreground?.argv) ?? executableAgent(term.argv);
}

export function hcLaunchedShell(term: HcTerminal): boolean {
  return !Object.hasOwn(term.labels, AGENT_LABEL);
}

const RPC_ERRORS: Readonly<Record<string, string>> = {
  blocked: "the terminal is blocked",
  cancelled: "the request was cancelled",
  config: "the HC configuration is invalid",
  finished: "the terminal has finished",
  invalid_params: "the parameters were rejected",
  invalid_template: "the template is invalid",
  name_taken: "the terminal name is already in use",
  not_found: "the terminal was not found",
  spawn_failed: "the program could not be started",
  status_mismatch: "the terminal is no longer in the requested state",
  unavailable: "the core or terminal is unavailable",
  unsupported_generation: "the core uses an incompatible protocol generation",
};

function abortError(): Error {
  return new Error("The HC connection was closed");
}

function exchange<T>(
  reader: Readable,
  writer: Writable,
  signal: AbortSignal,
  timeout: number,
  request?: Request,
): Promise<T> {
  const method = request?.method ?? "hello";
  return new Promise<T>((resolve, reject) => {
    let buffer = "";
    let expected = 1;
    const timer = setTimeout(() => fail(new Error(`HC ${method} timed out`)), timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reader.off("data", onData);
      reader.off("end", closed);
      reader.off("close", closed);
    };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const abort = () => fail(abortError());
    const closed = () => fail(new Error(`HC ${method} connection closed before replying`));
    const write = (id: number, message: Request) => {
      writer.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`);
    };
    const onData = (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        if (end > MAX_REPLY_LENGTH) break;
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        type Reply = { jsonrpc?: string; id?: number; result?: T; error?: { data?: { kind?: string } } };
        let reply: Reply | null;
        try { reply = JSON.parse(line) as Reply | null; }
        catch { fail(new Error("HC returned an invalid JSON reply")); return; }
        if (reply?.id !== expected) continue;
        if (reply.jsonrpc !== "2.0") {
          fail(new Error("HC returned an invalid protocol reply"));
          return;
        }
        if (reply.error) {
          const kind = reply.error.data?.kind;
          const reason = kind && Object.hasOwn(RPC_ERRORS, kind) ? RPC_ERRORS[kind] : "the request failed";
          fail(new Error(`HC ${expected === 1 ? "hello" : method}: ${reason}`));
          return;
        }
        if (expected === 1) {
          const hello = reply.result as Partial<Hello> | undefined;
          if (hello?.generation !== GENERATION || typeof hello.version !== "string") {
            fail(new Error("HC returned an incompatible handshake"));
            return;
          }
          if (request) {
            expected = 2;
            write(expected, request);
            continue;
          }
        }
        if (reply.result === undefined) {
          fail(new Error(`HC ${method} returned no result`));
          return;
        }
        cleanup();
        resolve(reply.result);
        return;
      }
      if (buffer.length > MAX_REPLY_LENGTH) fail(new Error(`HC ${method} reply is too large`));
    };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    reader.setEncoding("utf8");
    reader.on("data", onData);
    reader.once("end", closed);
    reader.once("close", closed);
    write(expected, { method: "hello", params: { generation: GENERATION } });
  });
}

function statusSocket(): string {
  const session = process.env.HC_SESSION?.trim() || "default";
  if (session === "." || session === "..") throw new Error("HC_SESSION cannot be a relative directory");
  for (const char of session) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || '/\\:*?"<>|'.includes(char)) {
      throw new Error("HC_SESSION is not a valid core session name");
    }
  }
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const state = path.join(stateHome, "herdr-core", session);
  // The core writes its actual endpoint here, including one from config.toml.
  // A stale lock file is harmless: the handshake must still reach a live core.
  try {
    const active = fs.readFileSync(path.join(state, "core.lock"), "utf8");
    if (path.isAbsolute(active)) return active;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not read HC endpoint metadata");
  }
  const userRun = `/run/user/${process.getuid?.()}`;
  const runtime = process.env.XDG_RUNTIME_DIR || (fs.statSync(userRun, { throwIfNoEntry: false })?.isDirectory() ? userRun : null);
  return path.join(runtime ? path.join(runtime, "herdr-core") : state, `${session}.sock`);
}

function windowsCoreAbsent(stderr: string): boolean {
  let response: unknown;
  try {
    response = JSON.parse(stderr);
  } catch {
    return false;
  }
  if (!response || typeof response !== "object" || !("error" in response)) return false;
  const error = response.error;
  // Win32 ERROR_FILE_NOT_FOUND means the pipe does not exist, not that access was denied.
  return Boolean(error && typeof error === "object" &&
    "kind" in error && error.kind === "unavailable" &&
    "message" in error && typeof error.message === "string" && /\(os error 2\)$/.test(error.message));
}

export class HcClient {
  private binary: string | null = null;
  private socketOverride?: string;
  private connection = new AbortController();
  private disposed = false;

  get binaryPath(): string | null { return this.binary; }

  configure(binary: string | null, socketPath?: string): void {
    if (this.disposed) throw abortError();
    const override = socketPath?.trim() || undefined;
    if (binary === this.binary && override === this.socketOverride) return;
    this.connection.abort();
    this.connection = new AbortController();
    this.binary = binary;
    this.socketOverride = override;
  }

  dispose(): void {
    this.disposed = true;
    this.connection.abort();
  }

  private requireBinary(): string {
    if (this.disposed) throw abortError();
    if (!this.binary) throw new Error("The native HC CLI is not configured");
    return this.binary;
  }

  private env(): Record<string, string> {
    const socket = this.socketOverride || process.env.HC_SOCKET;
    return socket ? { HC_SOCKET: socket } : {};
  }

  private async rpc<T>(method: string, params: Params, timeout = RPC_TIMEOUT_MS): Promise<T> {
    const binary = this.requireBinary();
    // Plain NDJSON connections handle requests serially. A separate connection
    // lets list/keys complete while an interactive send is waiting on a draft.
    const child = spawn(binary, ["connect"], {
      env: { ...process.env, ...this.env() }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const lifetime = new AbortController();
    const abortChild = () => lifetime.abort();
    this.connection.signal.addEventListener("abort", abortChild, { once: true });
    child.on("error", abortChild);
    child.stdin.on("error", abortChild);
    child.stdout.on("error", abortChild);
    const signal = this.connection.signal;
    try {
      return await exchange<T>(child.stdout, child.stdin, lifetime.signal, timeout, { method, params });
    } finally {
      signal.removeEventListener("abort", abortChild);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
    }
  }

  owns(term: HcTerminal, vaultPath: string, sessionName: string): boolean {
    return localAddress(term.address) && term.labels[SCOPE_LABEL] === scopeFor(canonical(vaultPath), sessionName);
  }

  async list(vaultPath: string, sessionName: string): Promise<HcTerminal[]> {
    const { terminals } = await this.rpc<{ terminals: HcTerminal[] }>("terminal.list", {});
    const vaultAlias = path.resolve(vaultPath);
    const vault = canonical(vaultAlias);
    const scope = scopeFor(vault, sessionName);
    return terminals.filter((term) => term.state === "live" && localAddress(term.address) && (
      Object.hasOwn(term.labels, SCOPE_LABEL)
        ? term.labels[SCOPE_LABEL] === scope
        : path.isAbsolute(term.cwd) &&
          (pathWithin(vault, term.cwd) || pathWithin(vaultAlias, term.cwd)) &&
          pathWithin(vault, canonical(term.cwd))
    ));
  }

  run(options: {
    vaultPath: string; sessionName: string; cwd: string; env: Record<string, string>;
    argv?: string[]; name?: string; agentKind?: string;
  }): Promise<HcTerminal> {
    const { vaultPath, sessionName, cwd, env, argv, name, agentKind } = options;
    const labels: Record<string, string> = { [SCOPE_LABEL]: scopeFor(canonical(vaultPath), sessionName) };
    if (agentKind) labels[AGENT_LABEL] = agentKind;
    return this.rpc("terminal.run", { cwd, env, argv, name, labels, no_parent: true, no_notify: true, wait: false });
  }

  async send(id: string, text: string, onlyIf?: "idle" | "working"): Promise<void> {
    await this.rpc("terminal.send", { ...terminalParams(id), text, if: onlyIf }, SEND_TIMEOUT_MS);
  }

  async keys(id: string, keys: string[]): Promise<void> {
    await this.rpc("terminal.keys", { ...terminalParams(id), keys });
  }

  async kill(id: string): Promise<void> {
    await this.rpc("terminal.kill", terminalParams(id));
  }

  async read(id: string, lines: number): Promise<string> {
    const result = await this.rpc<{ text: string }>("terminal.read", { ...terminalParams(id), lines });
    return result.text;
  }

  private cli(
    args: string[], timeout: number, signal = this.connection.signal,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const binary = this.requireBinary();
    return new Promise((resolve, reject) => {
      execFile(binary, args, { env: { ...process.env, ...this.env() }, timeout, signal, windowsHide: true },
        (error, stdout, stderr) => {
          if (signal.aborted) {
            reject(abortError());
          } else if (error && typeof error.code !== "number") {
            reject(new Error(`HC ${args[0]} failed`));
          } else {
            resolve({ exitCode: Number(error?.code ?? 0), stdout, stderr });
          }
        });
    });
  }

  async status(): Promise<{ version: string; generation: number; socketPath: string | null; running: boolean }> {
    this.requireBinary();
    const signal = this.connection.signal;
    if (WIN) {
      // Windows locks the endpoint metadata exclusively. The native CLI resolves
      // configured named pipes itself, and `server status` never starts a core here.
      const { exitCode, stdout, stderr } = await this.cli(["server", "status", "--json"], STATUS_TIMEOUT_MS, signal);
      const socketPath = this.env().HC_SOCKET ?? null;
      if (exitCode === 0) {
        const status: unknown = JSON.parse(stdout);
        if (!status || typeof status !== "object" || !("version" in status) || typeof status.version !== "string") {
          throw new Error("HC returned an invalid server status");
        }
        return { version: status.version, generation: GENERATION, socketPath, running: true };
      }
      if (!windowsCoreAbsent(stderr)) throw new Error("Could not reach the Windows HC core. Check `hc server status`.");
      return this.stoppedStatus(socketPath, signal);
    }
    const socketPath = this.env().HC_SOCKET || statusSocket();
    const socket = createConnection(socketPath);
    let socketError: NodeJS.ErrnoException | undefined;
    socket.on("error", (error: NodeJS.ErrnoException) => { socketError = error; });
    try {
      const { version, generation } = await exchange<Hello>(socket, socket, signal, STATUS_TIMEOUT_MS);
      return { version, generation, socketPath, running: true };
    } catch (error) {
      if (signal.aborted) throw abortError();
      // A missing/refused socket is normally just a stopped core. Permission,
      // protocol and timeout errors should not look like permission to start it.
      if (socketError?.code !== "ENOENT" && socketError?.code !== "ECONNREFUSED") {
        if (socketError) throw new Error("Could not reach the local HC socket");
        throw error;
      }
    } finally {
      socket.destroy();
    }
    return this.stoppedStatus(socketPath, signal);
  }

  private async stoppedStatus(socketPath: string | null, signal: AbortSignal) {
    const { exitCode, stdout } = await this.cli(["--version"], STATUS_TIMEOUT_MS, signal);
    const version = exitCode === 0 ? HC_VERSION.exec(stdout.trim())?.[1] : undefined;
    if (!version) throw new Error("The configured executable is not the native HC CLI");
    return { version, generation: GENERATION, socketPath, running: false };
  }

  async start(): Promise<void> {
    // On Windows non-interactive client commands can require explicit start.
    const { exitCode } = await this.cli(["server", "start", "--json"], RPC_TIMEOUT_MS);
    if (exitCode !== 0) throw new Error("HC server start failed");
  }

  attach(id: string): { command: string; args: string[]; env: Record<string, string> } {
    terminalParams(id);
    return { command: this.requireBinary(), args: ["attach", id], env: this.env() };
  }
}
