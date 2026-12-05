import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { HcClient, hcAgentKind, resolveHcBinary, type HcTerminal } from "../src/herdr/hc-client";

const unixOnly = { skip: process.platform === "win32" };

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-hc-"));
  const binary = path.join(dir, "test-hc");
  const log = path.join(dir, "rpc.jsonl");
  const catalog = path.join(dir, "terminals.json");
  const socket = path.join(dir, "hc.sock");
  fs.writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify({args: process.argv.slice(2), socket: process.env.HC_SOCKET}) + '\\n');
if (process.argv[2] === '--version') {
  console.log('hc 0.1.23');
} else if (process.argv[2] === 'server') {
  if (process.argv[3] !== 'start') process.exitCode = 1;
} else if (process.argv[2] === 'connect') {
  let handshaken = false;
  readline.createInterface({input: process.stdin}).on('line', (line) => {
    const request = JSON.parse(line);
    const {id, method, params} = request;
    fs.appendFileSync(log, line + '\\n');
    const reply = (value) => {
      const frame = JSON.stringify({jsonrpc: '2.0', id, ...value}) + '\\n';
      process.stdout.write(frame.slice(0, 8));
      setImmediate(() => process.stdout.write(frame.slice(8)));
    };
    if (method === 'hello' && params.generation === 1) {
      handshaken = true;
      reply({result: {generation: 1, version: '0.1.23'}});
    } else if (!handshaken) {
      process.exitCode = 1;
      process.stdin.destroy();
    } else if (method === 'terminal.run') {
      const {cwd, labels, argv, name} = params;
      reply({result: {address: 't1', cwd, labels, argv, name, state: 'live'}});
    } else if (method === 'terminal.list') {
      reply({result: {terminals: JSON.parse(fs.readFileSync(${JSON.stringify(catalog)}, 'utf8'))}});
    } else if (method === 'terminal.read') {
      reply({result: {text: 'résumé', complete: true, how: 'history'}});
    } else if (method === 'terminal.send' && params.terminal === 't2') {
      reply({error: {code: -32000, message: params.text, data: {kind: 'blocked'}}});
    } else {
      reply({result: {turn: 1}});
    }
  });
} else {
  process.exitCode = 1;
}
`, { mode: 0o700 });
  const client = new HcClient();
  client.configure(binary, socket);
  return {
    dir, binary, socket, client,
    setCatalog: (terminals: HcTerminal[]) => fs.writeFileSync(catalog, JSON.stringify(terminals)),
    requests: () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    close() {
      client.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("discovers the official core instead of a different hc or a relative PATH entry", unixOnly, (t) => {
  const f = fixture();
  t.after(() => f.close());
  const actual = path.join(f.dir, "verified");
  fs.mkdirSync(actual);
  const installed = path.join(actual, "herdr-core");
  fs.copyFileSync(f.binary, installed);
  fs.chmodSync(installed, 0o700);
  fs.writeFileSync(path.join(actual, "hc"), "#!/bin/sh\nprintf 'different command\\n'\n", { mode: 0o700 });
  const relative = path.relative(process.cwd(), f.dir);
  fs.copyFileSync(installed, path.join(f.dir, "herdr-core"));
  fs.chmodSync(path.join(f.dir, "herdr-core"), 0o700);
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = [relative, actual].join(path.delimiter);
    assert.equal(resolveHcBinary(), installed);
    assert.equal(resolveHcBinary(path.join(actual, "hc")), null);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

it("keeps HC listings local and scoped to the vault and selected Mission Control session", unixOnly, async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const vault = path.join(f.dir, "vault");
  const otherVault = path.join(f.dir, "vault-other");
  const worktree = path.join(f.dir, "worktree");
  fs.mkdirSync(path.join(vault, "sub"), { recursive: true });
  fs.mkdirSync(otherVault);
  fs.mkdirSync(worktree);
  fs.symlinkSync(otherVault, path.join(vault, "outside"), "dir");
  const owned = await f.client.run({
    vaultPath: vault, sessionName: "main", cwd: worktree,
    argv: ["/usr/bin/claude", "--continue"], env: { SAMPLE_VAR: "launch value" }, name: "agent", agentKind: "claude",
  });
  const external = (address: string, cwd: string): HcTerminal => ({ address, cwd, argv: ["bash"], labels: {}, state: "live" });
  f.setCatalog([
    owned,
    external("t2", path.join(vault, "sub")),
    external("t3", otherVault),
    external("t4", path.join(vault, "outside")),
    { ...owned, address: "host/t5" },
    { ...owned, address: "t6", state: "finished" },
    { ...owned, address: "t7", cwd: vault },
  ]);
  assert.deepEqual((await f.client.list(vault, "main")).map(({ address }) => address), ["t1", "t2", "t7"]);
  assert.deepEqual((await f.client.list(vault, "other")).map(({ address }) => address), ["t2"]);
  assert.deepEqual((await f.client.list(otherVault, "main")).map(({ address }) => address), ["t3"]);
  assert.equal(f.client.owns(owned, vault, "main"), true);
  assert.equal(f.client.owns(owned, otherVault, "main"), false);
  assert.equal(f.client.owns(external("t2", vault), vault, "main"), false);
  assert.equal(hcAgentKind(owned), "claude");
  assert.equal(hcAgentKind(external("t2", vault)), undefined);
  assert.equal(hcAgentKind({ ...external("t3", vault), status: { state: "working", app: "codex" } }), "codex");
  assert.equal(hcAgentKind({ ...external("t4", vault), argv: ["/a/bin/cursor-agent"] }), "cursor");
  const run = f.requests().find(({ method }) => method === "terminal.run");
  assert.deepEqual(run.params.env, { SAMPLE_VAR: "launch value" });
  assert.equal(run.params.no_parent, true);
});

it("uses the native RPC contract without force, retries, or echoed errors", unixOnly, async (t) => {
  const f = fixture();
  t.after(() => f.close());
  await f.client.send("t1", "line one\nline two", "idle");
  await assert.rejects(f.client.send("t2", "do not expose this payload"), /^Error: HC terminal\.send: the terminal is blocked$/);
  await f.client.keys("t1", ["ctrl+c"]);
  assert.equal(await f.client.read("t1", 24), "résumé");
  await f.client.kill("t1");
  await assert.rejects(f.client.kill("host/t1"), /local HC terminal address/);
  assert.deepEqual(f.requests().filter(({ id }) => id === 2).map(({ method, params }) => ({ method, params })), [
    { method: "terminal.send", params: { terminal: "t1", text: "line one\nline two", if: "idle" } },
    { method: "terminal.send", params: { terminal: "t2", text: "do not expose this payload" } },
    { method: "terminal.keys", params: { terminal: "t1", keys: ["ctrl+c"] } },
    { method: "terminal.read", params: { terminal: "t1", lines: 24 } },
    { method: "terminal.kill", params: { terminal: "t1" } },
  ]);
  assert.deepEqual(f.client.attach("t1"), { command: f.binary, args: ["attach", "t1"], env: { HC_SOCKET: f.socket } });
});

it("probes the existing endpoint without starting a stopped core", unixOnly, async (t) => {
  const f = fixture();
  t.after(() => f.close());
  assert.equal(resolveHcBinary(f.binary), f.binary);
  assert.deepEqual(await f.client.status(), { version: "0.1.23", generation: 1, socketPath: f.socket, running: false });
  const requests = f.requests();
  assert.deepEqual(requests.map(({ args }) => args), [["--version"], ["--version"]]);
  assert.equal(requests[1].socket, f.socket);
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const { id } = JSON.parse(buffer);
      socket.end(`${JSON.stringify({ jsonrpc: "2.0", id, result: { generation: 1, version: "0.1.24", extra: true } })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(f.socket, resolve));
  try {
    assert.deepEqual(await f.client.status(), { version: "0.1.24", generation: 1, socketPath: f.socket, running: true });
    await f.client.start();
    assert.deepEqual(f.requests().at(-1), { args: ["server", "start", "--json"], socket: f.socket });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("rejects an in-flight native send when disposed and refuses future requests", unixOnly, async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const pending = f.client.send("t1", "pending");
  f.client.dispose();
  await assert.rejects(pending, /HC connection was closed/);
  await assert.rejects(f.client.send("t1", "afterwards"), /HC connection was closed/);
});
