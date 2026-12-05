import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { HcClient, resolveHcBinary } from "../src/herdr/hc-client";
import { PtySession } from "../src/terminal/pty-host";

const binary = process.env.OBS_HERDR_HC_TEST_BIN;
const readyText = "MC_HC_READY";
const attachText = "MC_HC_ATTACH:tty-check";
const sendText = "MC_HC_ATTACH:rpc-check";
const childScript = `
const io = require('node:readline').createInterface({ input: process.stdin });
console.log('${readyText}', process.env.MC_HC_ENV);
io.on('line', (line) => console.log('MC_HC_ATTACH:' + line));
`;

it("attaches to a vault terminal and leaves it running when the platform PTY closes", {
  skip: !binary && "Set OBS_HERDR_HC_TEST_BIN to a native herdr-core executable",
  timeout: 60_000,
}, async () => {
  assert.ok(binary);
  assert.equal(resolveHcBinary(binary), path.normalize(binary));
  const scratch = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "mc-hc-"));
  const vault = path.join(scratch, "Smoke Vault");
  fs.mkdirSync(vault);
  const overrides = {
    HC_SESSION: `mc-ci-${path.basename(scratch).slice(-6)}`,
    HC_SOCKET: undefined,
    HC_TERMINAL_ID: undefined,
    XDG_CONFIG_HOME: path.join(scratch, "config"),
    XDG_STATE_HOME: path.join(scratch, "state"),
    XDG_RUNTIME_DIR: scratch,
  };
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const host = globalThis as typeof globalThis & { window?: typeof globalThis };
  host.window ??= host;
  const client = new HcClient();
  client.configure(binary);
  let started = false;
  let pty: PtySession | undefined;
  try {
    assert.equal((await client.status()).running, false, "status must not start the core");
    await client.start();
    started = true;
    assert.equal((await client.status()).running, true, "discover the native endpoint without a socket override");

    const terminal = await client.run({
      vaultPath: vault, sessionName: "smoke", cwd: vault,
      argv: [process.execPath, "-e", childScript], env: { MC_HC_ENV: "launch-env-ok" },
    });
    assert.deepEqual((await client.list(vault, "smoke")).map(({ address }) => address), [terminal.address]);
    assert.deepEqual(await client.list(vault, "other"), [], "owned terminals belong only to their vault session");

    const attached = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    let screen = "";
    let typed = false;
    const deadline = setTimeout(() => {
      const error = new Error(`The platform PTY did not echo expected output: ${JSON.stringify(screen.slice(-1200))}`);
      attached.reject(error);
      sent.reject(error);
    }, 20_000);
    try {
      pty = new PtySession({
        ...client.attach(terminal.address), cwd: vault, cols: 80, rows: 24,
        onData(chunk) {
          screen = (screen + chunk).slice(-16_384);
          if (!typed && screen.includes(`${readyText} launch-env-ok`)) {
            typed = true;
            pty?.write("tty-check\r");
          }
          if (screen.includes(attachText)) attached.resolve();
          if (screen.includes(sendText)) sent.resolve();
        },
        onExit(code, signal) {
          const error = new Error(`Platform PTY exited early (${code ?? signal}): ${JSON.stringify(screen.slice(-1200))}`);
          attached.reject(error);
          sent.reject(error);
        },
      });
      await Promise.all([attached.promise.then(() => client.send(terminal.address, "rpc-check")), sent.promise]);
    } finally {
      clearTimeout(deadline);
      pty?.dispose();
    }

    assert.equal((await client.list(vault, "smoke"))[0]?.state, "live", "closing the viewer must leave the terminal live");
    assert.match(await client.read(terminal.address, 0), /MC_HC_ATTACH:rpc-check/);
    await client.kill(terminal.address);
    assert.deepEqual(await client.list(vault, "smoke"), []);
    assert.equal((await client.status()).running, true, "stopping a terminal must not stop the core");
  } finally {
    client.dispose();
    try {
      if (started) execFileSync(binary, ["server", "stop", "--json"], { timeout: 8_000, windowsHide: true, stdio: "ignore" });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
