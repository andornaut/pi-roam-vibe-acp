// Integration tests with a real Pi Roam server, Vibe models, and a scripted `vibe-acp` wrapper.
import assert from "node:assert/strict";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  BACKGROUND_CONTEXT as context,
  idOf,
  type SessionId,
  sessionOf,
  ThingsList,
  until,
  uuidv7,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import {
  AgentConversation,
  AgentKind,
  SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
  builtInPlugin,
  owner as machineOwner,
  type PagePerson,
  person,
  TEST_MODEL_PROVIDER,
  testHarness,
  type TestServer,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { AgentDoc, ProviderDoc } from "@earendil-works/pi-roam/v1/worker";
import { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";

import {
  VibeModels,
  type VibeSettings,
  type VibeSettingsChange,
} from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE = join(
  ROOT,
  "node_modules/@andornaut/pi-vibe-acp/test/fake-agent.mjs",
);

// The checks container runs as a user without a passwd entry.
os.userInfo = (() => ({
  uid: 1,
  gid: 1,
  username: "check",
  homedir: tmpdir(),
  shell: null,
})) as never;
syncBuiltinESMExports();

let t: TestServer;
let owner: PagePerson;
let scratch: string;
let wrapper: string;
let deadline: number;

beforeEach(async () => {
  deadline = Date.now() + 40_000;
  scratch = await mkdtemp(join(tmpdir(), "vibe-test-"));
  wrapper = join(scratch, "vibe-acp");
  await behave("mcp-tool");
  process.env.VIBE_HOME = join(scratch, "home");
  t = await testServer({ plugins: [await staged()] }, context);
  owner = await machineOwner(t, context);
  await configure({ command: wrapper });
});

afterEach(async () => {
  await t?.close(context);
  await rm(scratch, { recursive: true, force: true });
});

/** Chooses what the scripted agent does; processes started later follow it. */
async function behave(
  behavior: string,
  ...more: readonly string[]
): Promise<void> {
  await writeWrapper(wrapper, behavior, ...more);
}

/** Writes an executable wrapper around the scripted agent. */
async function writeWrapper(
  executable: string,
  behavior: string,
  ...more: readonly string[]
): Promise<void> {
  await writeWrapperWithNodeOptions(executable, [], behavior, ...more);
}

/** Writes a wrapper with Node options before the scripted agent. */
async function writeWrapperWithNodeOptions(
  executable: string,
  nodeOptions: readonly string[],
  behavior: string,
  ...more: readonly string[]
): Promise<void> {
  const args = [
    process.execPath,
    ...nodeOptions,
    FAKE,
    "--behavior",
    behavior,
    "--spawn-log",
    join(scratch, "spawns"),
    "--report",
    join(scratch, "report-{pid}.json"),
    ...more,
  ];
  await writeFile(
    executable,
    `#!/bin/sh\nexec ${args.map(shellQuote).join(" ")} "$@"\n`,
    { mode: 0o755 },
  );
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A copy of the plugin with production packages only, excluding development and peer dependencies. */
async function staged(steerLog?: string): Promise<string> {
  const to = join(scratch, steerLog === undefined ? "plugin" : "plugin-steer");
  await cp(ROOT, to, {
    recursive: true,
    filter: (path) =>
      !/^(node_modules|test|tests|docs|\.git)(\/|$)/.test(
        path.slice(ROOT.length),
      ),
  });
  // Startup refreshes the catalog before the owner can save the command.
  const contract = join(to, "contract.ts");
  const source = await readFile(contract, "utf8");
  const anchor = 'command: "",';
  assert.equal(
    source.split(anchor).length - 1,
    1,
    "expected one blank command default",
  );
  await writeFile(
    contract,
    source.replace(anchor, `command: ${JSON.stringify(wrapper)},`),
  );
  const lock = JSON.parse(
    await readFile(join(ROOT, "package-lock.json"), "utf8"),
  ) as { packages: Record<string, { dev?: boolean; peer?: boolean }> };
  const installed = Object.entries(lock.packages).filter(
    ([path, { dev, peer }]) =>
      path.lastIndexOf("node_modules/") === 0 && dev !== true && peer !== true,
  );
  await Promise.all(
    installed.map(([path]) =>
      cp(join(ROOT, path), join(to, path), { force: true, recursive: true }),
    ),
  );
  if (steerLog !== undefined) {
    const file = join(
      to,
      "node_modules/@andornaut/pi-vibe-acp/extensions/lib/provider-session.ts",
    );
    const source = await readFile(file, "utf8");
    const importAnchor =
      'import { createHash, randomBytes } from "node:crypto";';
    const methodAnchor =
      "  notifySteerRequested(cwd: string, sessionId?: string): void {\n";
    assert.equal(source.split(importAnchor).length - 1, 1);
    assert.equal(source.split(methodAnchor).length - 1, 1);
    await writeFile(
      file,
      source
        .replace(
          importAnchor,
          `import { appendFileSync } from "node:fs";\n${importAnchor}`,
        )
        .replace(
          methodAnchor,
          `${methodAnchor}    appendFileSync(${JSON.stringify(steerLog)}, ` +
            `JSON.stringify({ cwd, sessionId }) + "\\n");\n`,
        ),
    );
  }
  return to;
}

/** Polls `read` every 250 ms for a defined result, throwing after the deadline. */
async function poll<T>(
  read: () => Promise<T | undefined>,
  what: string,
): Promise<T> {
  const answer = await read();
  if (answer !== undefined) {
    return answer;
  }
  if (Date.now() > deadline) {
    throw new Error(`Waited too long for ${what}`);
  }
  await delay(250);
  return poll(read, what);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function start(
  expectedModels: readonly string[] = ["fake-one", "fake-two"],
): Promise<SessionId> {
  return t.host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    const pi = await things.pi({}, ctx);
    const models = withTicks(
      await ctx.get(SessionModels, { workspace: pi, agents: "new" }),
      "worker",
    )!;
    await until(models.complete, Boolean, within("the models", ctx));
    const row = await poll(
      async () =>
        (await models.list({}, ctx)).find((each) => {
          const ids = each.models.map(({ model }) => model);
          return (
            ids.length === expectedModels.length &&
            ids.every((id, index) => id === expectedModels[index])
          );
        }),
      `the Vibe models ${expectedModels.join(", ")}`,
    );
    assert.deepEqual(
      row.models.map(({ model }) => model),
      expectedModels,
    );
    const { workspace } = await makeWorkspace(
      things,
      SessionWorkspace,
      {
        workspace: pi,
        name: "Vibe",
        input: {
          model: {
            provider: row.provider,
            model: row.models[0]!.model,
            thinking: "off",
          },
        } as never,
        by: { kind: "person", person: owner.person },
      },
      ctx,
    );
    return sessionOf(workspace);
  }, context);
}

function textOf(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  return message?.role === "assistant"
    ? message.content.map((p) => (p.type === "text" ? p.text : "")).join("")
    : "";
}

function userTextOf(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message?.role !== "user") {
    return "";
  }
  return typeof message.content === "string"
    ? message.content
    : message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
}

/** Sends `text` and returns the resulting entries through the final assistant reply. */
async function say(session: SessionId, text: string): Promise<EntryRecord[]> {
  return (await t.client(owner, context)).root(async (ctx) => {
    const things = await ctx.get(ThingsList, {
      workspace: session,
      kind: AgentKind.name,
      from: "",
    } as never);
    const [row] = (
      await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))
    ).rows;
    const agent = await ctx.get(AgentKind.contract, {
      workspace: session,
      thing: idOf(AgentKind, row!)!,
    } as never);
    const main = await until(
      agent.main,
      (k) => k !== null,
      within("main", ctx),
    );
    const feed = await ctx.get(AgentConversation, {
      session,
      conversation: main!,
    });
    const read = withTicks(feed, "read")!;
    const entries = async () =>
      (await read.entries({ limit: 50, order: "ascending" }, ctx))
        .items as EntryRecord[];
    const before = (await entries()).length;
    await withTicks(feed, "send")!.submit(
      { parts: [text], whenBusy: "steer", requestId: uuidv7() },
      ctx,
    );
    return poll(async () => {
      const now = (await entries()).slice(before);
      const message = now.at(-1)?.model?.[0];
      return message?.role === "assistant" &&
        !message.content.some((part) => part.type === "toolCall")
        ? now
        : undefined;
    }, "the reply");
  }, context);
}

/** The process ids of the agents started for conversations and for the catalog, oldest first. */
async function started(): Promise<number[]> {
  const lines = (await readFile(join(scratch, "spawns"), "utf8")).trim();
  return lines
    .split("\n")
    .map((line) => (JSON.parse(line) as { pid: number }).pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pids: readonly number[]): Promise<void> {
  await poll(
    async () => (pids.some(alive) ? undefined : true),
    "Vibe's processes to end",
  );
}

const RESULT = /^mcp-result:Script completed[^]*42$/;

it("runs the model's tool calls in Pi Roam and keeps one Vibe session across turns", async () => {
  const session = await start();
  const listed = await started();
  const first = await say(session, "first");
  assert.deepEqual(
    first.map(({ kind }) => kind).filter((kind) => kind !== "pi.system"),
    ["pi.harness.input", "pi.assistant", "pi.tool-result", "pi.assistant"],
  );
  assert.match(textOf(first.at(-1)), RESULT);
  assert.match(textOf((await say(session, "second")).at(-1)), RESULT);
  const conversation = (await started()).slice(listed.length);
  assert.equal(conversation.length, 1);
  assert.equal(alive(conversation[0]!), true);
  await t.close(context);
  await gone(await started());
});

it("finishes a running turn when the plugin is replaced", async () => {
  await behave("normal", "--turn-delay", "6000");
  const session = await start();
  const listed = (await started()).length;
  const reply = say(session, "first");
  await poll(
    async () => ((await started()).length > listed ? true : undefined),
    "the conversation's agent",
  );
  await delay(1500);
  // Only a change of the built code replaces the running version: a comment does not.
  const file = join(scratch, "plugin", "worker.ts");
  const source = await readFile(file, "utf8");
  await writeFile(file, source.replace("Pi Bridge", "Pi Bridge 2"));
  await t.apply(context);
  const message = (await reply).at(-1)?.model?.[0];
  assert.equal(
    message?.role === "assistant" ? message.stopReason : undefined,
    "stop",
  );
  await gone((await started()).slice(listed));
});

it("continues a conversation after Pi Roam restarts", async () => {
  const session = await start();
  assert.match(textOf((await say(session, "first")).at(-1)), RESULT);
  const before = await started();
  // eslint-disable-next-line require-atomic-updates -- Cases run one at a time.
  t = await t.restart(context);
  await gone(before);
  assert.match(textOf((await say(session, "second")).at(-1)), RESULT);
  assert.ok((await started()).length > before.length);
});

/** The models offered to new agents now, without waiting for a later refresh. */
async function offered(): Promise<string[]> {
  return t.host.root(async (ctx) => {
    const models = withTicks(
      await ctx.get(SessionModels, { workspace: await piOf(), agents: "new" }),
      "worker",
    )!;
    await until(models.complete, Boolean, within("the models", ctx));
    return (await models.list({}, ctx)).flatMap((row) =>
      row.models.map(({ model }) => model),
    );
  }, context);
}

it("offers the last list at once after a restart and a replacement, while Vibe does not answer", async () => {
  await start();
  await writeWrapperWithNodeOptions(
    wrapper,
    ["-e", "process.exit(1)"],
    "mcp-tool",
  );
  // eslint-disable-next-line require-atomic-updates -- Cases run one at a time.
  t = await t.restart(context);
  assert.deepEqual(await offered(), ["fake-one", "fake-two"]);
  const file = join(scratch, "plugin", "models.ts");
  const source = await readFile(file, "utf8");
  const anchor = "listed no models";
  assert.equal(
    source.split(anchor).length - 1,
    1,
    "expected one listed no models anchor",
  );
  await writeFile(file, source.replace(anchor, "listed nothing"));
  await t.apply(context);
  assert.deepEqual(await offered(), ["fake-one", "fake-two"]);
});

type Report = {
  readonly behavior: string;
  readonly permissionOutcomes: readonly string[];
  readonly env: { readonly VIBE_DEFAULT_AGENT: string | null };
  readonly prompts: readonly string[];
  readonly cancelReceived: boolean;
  readonly cancelCount: number;
  readonly newSessionIds: readonly string[];
  readonly closedSessionIds: readonly string[];
  readonly overlaps: number;
};

/** Reports from agent processes that received at least one prompt. */
async function reports(): Promise<Report[]> {
  const names = (await readdir(scratch)).filter((name) =>
    /^report-\d+\.json$/.test(name),
  );
  const all = await Promise.all(
    names.map(
      async (name) =>
        JSON.parse(await readFile(join(scratch, name), "utf8")) as Report,
    ),
  );
  return all.filter(({ prompts }) => prompts.length > 0);
}

/** Changes the plugin's settings as `who`. */
async function configure(
  change: VibeSettingsChange,
  who: PagePerson = owner,
): Promise<VibeSettings> {
  return configureAt(t, who, change);
}

async function configureAt(
  server: TestServer,
  who: PagePerson,
  change: VibeSettingsChange,
): Promise<VibeSettings> {
  return (await server.client(who, context)).root(async (ctx) => {
    const things = await ctx.get(ThingsList, {
      workspace: await piOf(server),
      kind: VibeModels.name,
      from: "here",
    });
    const [row] = (
      await until(
        things.list,
        (l) => l.rows.length > 0,
        within("provider", ctx),
      )
    ).rows;
    const provider = await ctx.get(VibeModels.contract, {
      workspace: await piOf(server),
      thing: idOf(VibeModels, row!)!,
    });
    const edit = withTicks(provider, "edit");
    if (edit === undefined) {
      throw new Error("no Edit");
    }
    return edit.configure(change, ctx);
  }, context);
}

/** Reads the plugin's settings and effective command as `who`. */
async function readSettings(who: PagePerson = owner): Promise<{
  settings: VibeSettings;
  commandPath: string;
  canConfigure: boolean;
}> {
  return (await t.client(who, context)).root(async (ctx) => {
    const things = await ctx.get(ThingsList, {
      workspace: await piOf(t),
      kind: VibeModels.name,
      from: "here",
    });
    const [row] = (
      await until(
        things.list,
        (l) => l.rows.length > 0,
        within("provider", ctx),
      )
    ).rows;
    const provider = await ctx.get(VibeModels.contract, {
      workspace: await piOf(t),
      thing: idOf(VibeModels, row!)!,
    });
    const read = withTicks(provider, "readSettings");
    if (read === undefined) {
      throw new Error("no ReadSettings");
    }
    assert.ok(read.settings);
    assert.ok(read.commandPath);
    return {
      settings: await until(
        read.settings,
        () => true,
        within("the Vibe settings", ctx),
      ),
      commandPath: await until(
        read.commandPath,
        () => true,
        within("the Vibe command path", ctx),
      ),
      canConfigure: read.configure !== undefined,
    };
  }, context);
}

async function piOf(server: TestServer = t) {
  return server.host.root(
    async (ctx) => (await ctx.get(Things, {})).pi({}, ctx),
    context,
  );
}

const CASES = [
  {
    name: "refuses Vibe's own tools by default",
    change: {},
    agent: "pi-bridge",
    outcome: "cancelled",
  },
  {
    name: "gives auto approval no effect while Vibe's own tools are off",
    change: { autoApprove: true },
    agent: "pi-bridge",
    outcome: "cancelled",
  },
  {
    name: "refuses requests when only Vibe's own tools are on",
    change: { ownTools: true },
    agent: null,
    outcome: "cancelled",
  },
  {
    name: "approves requests when both are on",
    change: { ownTools: true, autoApprove: true },
    agent: null,
    outcome: "selected:allow_once",
  },
] as const;

for (const { agent, change, name, outcome } of CASES) {
  it(name, async () => {
    await behave("normal");
    await configure(change);
    await say(await start(), "first");
    await t.close(context);
    const [report, ...others] = await poll(async () => {
      const found = await reports();
      return found.length > 0 ? found : undefined;
    }, "the agent's report");
    assert.deepEqual(others, []);
    assert.equal(report?.env.VIBE_DEFAULT_AGENT, agent);
    assert.deepEqual(report?.permissionOutcomes, [outcome]);
  });
}

for (const ownTools of [false, true]) {
  it(`turns off what lets Vibe wait for input, with its own tools ${ownTools ? "on" : "off"}`, async () => {
    const names = ["VIBE_ENABLE_SUBAGENTS", "VIBE_ENABLE_BACKGROUND_PROCESSES"];
    const seen = join(scratch, "environment.json");
    const hook = join(scratch, "environment.cjs");
    await writeFile(
      hook,
      `require("node:fs").writeFileSync(${JSON.stringify(seen)},
        JSON.stringify(${JSON.stringify(names)}.map((name) => process.env[name] ?? null)));`,
    );
    await configure({ ownTools });
    await poll(async () => {
      const models = await offered();
      return models.join(",") === "fake-one,fake-two" ? true : undefined;
    }, "the initial models");
    await writeWrapperWithNodeOptions(wrapper, ["--require", hook], "normal");
    const session = await start();
    await say(session, "first");
    assert.deepEqual(JSON.parse(await readFile(seen, "utf8")), [
      "false",
      "false",
    ]);
  });
}

it("passes the worker session ID to a started Vibe", async () => {
  const seen = join(scratch, "session-id.json");
  const hook = join(scratch, "session-id.cjs");
  await writeFile(
    hook,
    `require("node:fs").writeFileSync(${JSON.stringify(seen)},
      JSON.stringify(process.env.PI_ROAM_SESSION_ID ?? null));`,
  );
  await poll(async () => {
    const models = await offered();
    return models.join(",") === "fake-one,fake-two" ? true : undefined;
  }, "the initial models");
  await writeWrapperWithNodeOptions(wrapper, ["--require", hook], "normal");
  const session = await start();
  await say(session, "first");
  assert.equal(JSON.parse(await readFile(seen, "utf8")), session);
});

it("refreshes the catalog and uses a changed command for later sessions", async () => {
  const secondWrapper = join(scratch, "vibe-acp-second");
  await writeWrapper(secondWrapper, "normal", "--model-id", "second-model");
  assert.equal(
    (await configure({ command: secondWrapper })).command,
    secondWrapper,
  );
  const session = await start(["second-model"]);
  await say(session, "second");
  await t.close(context);
  await gone(await started());
  const behaviors = (await reports()).map(({ behavior }) => behavior);
  assert.deepEqual(behaviors, ["normal"]);
});

it("applies a change to a session that is already open, and keeps it over a restart", async () => {
  await behave("normal");
  const session = await start();
  await say(session, "first");
  await configure({ ownTools: true, autoApprove: true });
  await say(session, "second");
  // eslint-disable-next-line require-atomic-updates -- Cases run one at a time.
  t = await t.restart(context);
  assert.deepEqual(await configure({ idleMinutes: 5 }), {
    command: wrapper,
    idleMinutes: 5,
    ownTools: true,
    autoApprove: true,
  });
  const outcomes = (await reports()).flatMap((r) => r.permissionOutcomes);
  assert.deepEqual(outcomes.sort(), ["cancelled", "selected:allow_once"]);
});

it("refuses a path that is not a program and settings out of range", async () => {
  await assert.rejects(configure({ command: "vibe-acp" }), /full path/);
  await assert.rejects(configure({ command: scratch }), /not a program/);
  await assert.rejects(configure({ idleMinutes: 0 }));
  assert.equal((await configure({ command: wrapper })).command, wrapper);
});

it("reads and writes Settings through the public API without the UI", async () => {
  const ann = await person(
    t,
    { name: "Ann", in: [await piOf()], role: "viewer" },
    context,
  );
  const written = await configure({
    idleMinutes: 30,
    ownTools: true,
    autoApprove: true,
  });
  assert.deepEqual(written, {
    command: wrapper,
    idleMinutes: 30,
    ownTools: true,
    autoApprove: true,
  });
  const read = await readSettings(ann);
  assert.deepEqual(read.settings, written);
  assert.equal(read.commandPath, wrapper);
  assert.equal(read.canConfigure, false);
});

it("does not let an Editor change the settings", async () => {
  const ann = await person(
    t,
    { name: "Ann", in: [await piOf()], role: "editor" },
    context,
  );
  await assert.rejects(configure({ autoApprove: true }, ann), /no Edit/);
});

type SteerCall = {
  readonly cwd: string;
  readonly sessionId: string;
};

async function steerCalls(path: string): Promise<SteerCall[]> {
  try {
    const text = await readFile(path, "utf8");
    return text.trim() === ""
      ? []
      : text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as SteerCall);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

it("interrupts a pending ACP prompt and answers the canonical reprompt once", async () => {
  const gate = join(scratch, "steer-prompt-gate");
  const log = join(scratch, "steer-e2e.jsonl");
  await behave("provider-steering-pending", "--prompt-gate", gate);
  const plugin = await staged(log);
  const server = await testServer(
    { plugins: [plugin, TEST_MODEL_PROVIDER] },
    context,
  );
  try {
    const by = await machineOwner(server, context);
    assert.equal(
      (await configureAt(server, by, { command: wrapper })).command,
      wrapper,
    );
    const choice = await server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      const pi = await things.pi({}, ctx);
      const models = withTicks(
        await ctx.get(SessionModels, { workspace: pi, agents: "new" }),
        "worker",
      )!;
      await until(models.complete, Boolean, within("the models", ctx));
      const row = await poll(
        async () =>
          (await models.list({}, ctx)).find((each) => {
            const ids = each.models.map(({ model }) => model);
            return (
              ids.length === 2 &&
              ids.every((id, index) => id === ["fake-one", "fake-two"][index])
            );
          }),
        "the Vibe models",
      );
      assert.deepEqual(
        row.models.map(({ model }) => model),
        ["fake-one", "fake-two"],
      );
      return {
        provider: row.provider,
        model: row.models[0]!.model,
        thinking: "off",
      } as const;
    }, context);
    const firstReport = await (async () => {
      // The fixture supplies the faux provider; the real provider needs its worker too.
      const h = await testHarness(
        server,
        {
          plugins: [plugin, builtInPlugin("providers")],
          settings: "agent thing",
        },
        context,
      );
      try {
        const initial = await h.harness(context);
        const initialRoot = await initial.durable.root(context);
        const key = conversationKey(initialRoot.id);
        await (
          await server.client(by, context)
        ).root(async (ctx) => {
          const things = await ctx.get(ThingsList, {
            workspace: h.session,
            kind: AgentKind.name,
            from: "",
          } as never);
          const [row] = (
            await until(
              things.list,
              (listed) => listed.rows.length > 0,
              within("agent", ctx),
            )
          ).rows;
          const agent = await ctx.get(AgentKind.contract, {
            workspace: h.session,
            thing: idOf(AgentKind, row!)!,
          } as never);
          await withTicks(agent, "configure")!.setModel(
            { conversation: key, model: choice },
            ctx,
          );
        }, context);
        await h.restart(context);
        const open = await h.harness(context);
        const root = await open.durable.root(context);
        const settings = await h.host.registry(SessionSettings, context);
        await until(
          settings,
          (value) => {
            if (value?.known !== true) {
              return false;
            }
            const model = value.conversations.get(key)?.model ?? value.model;
            return (
              model !== null &&
              model !== undefined &&
              model.provider === choice.provider &&
              model.model === choice.model
            );
          },
          within("the Vibe settings", context),
        );
        const rootAgent = await poll(async () => {
          const state = await open.durable.snapshot(AgentDoc, root.id, context);
          const model = state?.model;
          if (
            state === undefined ||
            model === undefined ||
            model.provider !== choice.provider ||
            model.modelId !== choice.model
          ) {
            return undefined;
          }
          return state;
        }, "the root Vibe model");
        assert.equal(rootAgent.thinkingLevel, choice.thinking);
        const author = {
          kind: "person",
          person: by.person,
          name: by.name,
        } as const;
        const submit = (text: string, whenBusy: "steer" | "followUp") =>
          open.submit(
            key,
            { text, requestId: uuidv7(), author, whenBusy },
            context,
          );
        const record = async (id: Awaited<ReturnType<typeof submit>>) =>
          (await open.durable.submission(id, context))!.status(context);
        const placed = (id: Awaited<ReturnType<typeof submit>>) =>
          poll(async () => {
            const current = await record(id);
            if (current.type === "input" && current.status === "queued") {
              return undefined;
            }
            if (current.type !== "input" || current.status !== "placed") {
              throw new Error(
                `submission ${id} was not placed: ${current.status}`,
              );
            }
            return current;
          }, "the canonical placement");
        const answered = (id: Awaited<ReturnType<typeof submit>>) =>
          poll(async () => {
            const current = await record(id);
            if (
              current.type === "input" &&
              (current.status === "queued" || current.status === "placed")
            ) {
              return undefined;
            }
            if (current.type !== "input" || current.status !== "done") {
              throw new Error(
                `submission ${id} did not answer: ${current.status}`,
              );
            }
            return current;
          }, "the submission answer");
        const entries = async () =>
          (await root.entries({ order: "ascending" }, 100, undefined, context))
            .items as EntryRecord[];
        const first = await submit("first", "steer");
        assert.equal((await record(first)).status, "placed");
        await poll(
          async () =>
            (await fileExists(`${gate}.received`)) ? true : undefined,
          "the first ACP prompt",
        );
        await delay(150);
        const provider = await open.durable.snapshot(
          ProviderDoc,
          root.id,
          context,
        );
        assert.ok(provider);
        const followUp = await submit("followUp while busy", "followUp");
        await delay(150);
        assert.deepEqual(await steerCalls(log), []);
        assert.equal((await record(first)).status, "placed");
        assert.equal((await record(followUp)).status, "queued");
        const steer = await submit("steer while busy", "steer");
        const calls = await poll(async () => {
          const found = await steerCalls(log);
          return found.length > 0 ? found : undefined;
        }, "the host steer signal");
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.sessionId, provider.sessionId);
        const interrupted = await answered(first);
        const interruptedEntries = await entries();
        const interruptedAnswer = interruptedEntries.find(
          (entry) => entry.id === interrupted.answer,
        );
        assert.ok(interruptedAnswer);
        const interruptedMessage = interruptedAnswer.model?.[0];
        assert.equal(
          interruptedMessage?.role === "assistant"
            ? interruptedMessage.stopReason
            : undefined,
          "stop",
        );
        assert.equal(textOf(interruptedAnswer), "");
        const steerPlaced = await placed(steer);
        const followUpPlaced = await placed(followUp);
        const placedEntries = await entries();
        const steerEntries = placedEntries.filter((entry) =>
          userTextOf(entry).includes("steer while busy"),
        );
        assert.equal(steerEntries.length, 1);
        assert.equal(steerEntries[0]!.kind, "pi.harness.input");
        assert.equal(steerEntries[0]!.id, steerPlaced.entry);
        assert.equal(
          userTextOf(steerEntries[0]).split("steer while busy").length - 1,
          1,
        );
        const followUpEntries = placedEntries.filter((entry) =>
          userTextOf(entry).includes("followUp while busy"),
        );
        assert.equal(followUpEntries.length, 1);
        assert.equal(followUpEntries[0]!.kind, "pi.harness.input");
        assert.equal(followUpEntries[0]!.id, followUpPlaced.entry);
        assert.equal(
          userTextOf(followUpEntries[0]).split("followUp while busy").length -
            1,
          1,
        );
        const interruptedReports = await poll(async () => {
          const found = (await reports()).filter(
            (report) => report.behavior === "provider-steering-pending",
          );
          return found.length > 0 ? found : undefined;
        }, "the interrupted ACP report");
        assert.equal(interruptedReports.length, 1);
        const report = interruptedReports[0]!;
        assert.equal(report.cancelReceived, true);
        assert.equal(report.cancelCount, 1);
        assert.equal(report.overlaps, 0);
        assert.equal(report.prompts.length, 1);
        assert.equal(report.newSessionIds.length, 1);
        assert.ok(report.closedSessionIds.includes(report.newSessionIds[0]!));
        assert.ok(!report.prompts[0]!.includes("steer while busy"));
        assert.ok(!report.prompts[0]!.includes("followUp while busy"));
        await writeFile(gate, "");
        const [steerAnswer, followUpAnswer] = await Promise.all([
          answered(steer),
          answered(followUp),
        ]);
        const finalEntries = await entries();
        const canonicalAnswer = finalEntries.find(
          (entry) => entry.id === steerAnswer.answer,
        );
        assert.ok(canonicalAnswer);
        const canonicalMessage = canonicalAnswer.model?.[0];
        assert.equal(
          canonicalMessage?.role === "assistant"
            ? canonicalMessage.stopReason
            : undefined,
          "stop",
        );
        assert.equal(followUpAnswer.answer, steerAnswer.answer);
        assert.notEqual(textOf(canonicalAnswer), "");
        assert.equal(
          finalEntries.filter((entry) =>
            userTextOf(entry).includes("steer while busy"),
          ).length,
          1,
        );
        assert.equal(
          finalEntries.filter((entry) =>
            userTextOf(entry).includes("followUp while busy"),
          ).length,
          1,
        );
        return report;
      } finally {
        await writeFile(gate, "").catch(() => undefined);
        await h.close(context);
      }
    })();
    const finalReports = await poll(async () => {
      const found = (await reports()).filter(
        (report) => report.behavior === "provider-steering-pending",
      );
      return found.length >= 2 ? found : undefined;
    }, "the fresh ACP report");
    assert.equal(finalReports.length, 2);
    const secondReport = finalReports.find(
      (report) => report.newSessionIds[0] !== firstReport.newSessionIds[0],
    );
    assert.ok(secondReport);
    assert.equal(secondReport.cancelReceived, false);
    assert.equal(secondReport.cancelCount, 0);
    assert.equal(secondReport.overlaps, 0);
    assert.equal(secondReport.prompts.length, 1);
    assert.equal(secondReport.newSessionIds.length, 1);
    assert.notEqual(
      secondReport.newSessionIds[0],
      firstReport.newSessionIds[0],
    );
    assert.ok(
      secondReport.closedSessionIds.includes(secondReport.newSessionIds[0]!),
    );
    const prompt = secondReport.prompts[0]!;
    assert.equal(prompt.split("steer while busy").length - 1, 1);
    assert.equal(prompt.split("followUp while busy").length - 1, 1);
  } finally {
    await server.close(context);
  }
});

// Instrument the pinned fork's real notifier without replacing its behavior.
// This covers host observation, not the fork's cancellation or pre-tool phase check.
it("signals a host steer once and ignores initial backlog and followUp", async () => {
  const log = join(scratch, "steer.jsonl");
  const before = new Set(await readdir(tmpdir()));
  const plugin = await staged(log);
  const server = await testServer(
    { plugins: [plugin, TEST_MODEL_PROVIDER] },
    context,
  );
  let release: (() => void) | undefined;
  try {
    const h = await testHarness(
      server,
      { plugins: [plugin], settings: "agent thing" },
      context,
    );
    try {
      const open = await h.harness(context);
      const by = await machineOwner(server, context);
      const author = {
        kind: "person",
        person: by.person,
        name: by.name,
      } as const;
      const root = await open.durable.root(context);
      const rootAgent = await poll(async () => {
        const state = await open.durable.snapshot(AgentDoc, root.id, context);
        return state?.model === undefined ? undefined : state;
      }, "the root model");
      const model = rootAgent.model;
      assert.ok(model);
      const second = await open.durable.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model } },
        context,
      );
      const key = conversationKey(second.id);
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.respond([
        async () => {
          entered();
          await released;
          return fauxAssistantMessage("done");
        },
      ]);
      const submit = (text: string, whenBusy?: "steer" | "followUp") =>
        open.submit(
          key,
          {
            text,
            requestId: uuidv7(),
            author,
            ...(whenBusy === undefined ? {} : { whenBusy }),
          },
          context,
        );
      const first = await submit("hold");
      await enteredPromise;
      const provider = await open.durable.snapshot(
        ProviderDoc,
        second.id,
        context,
      );
      assert.ok(provider);
      await submit("initial steer", "steer");
      await submit("initial followUp", "followUp");
      assert.deepEqual(await steerCalls(log), []);

      await (
        await server.client(by, context)
      ).root(async (ctx) => {
        const things = await ctx.get(ThingsList, {
          workspace: h.session,
          kind: AgentKind.name,
          from: "",
        } as never);
        const [row] = (
          await until(
            things.list,
            (listed) => listed.rows.length > 0,
            within("agent", ctx),
          )
        ).rows;
        const agent = await ctx.get(AgentKind.contract, {
          workspace: h.session,
          thing: idOf(AgentKind, row!)!,
        } as never);
        await withTicks(agent, "configure")!.setMain(
          { conversation: key },
          ctx,
        );
      }, context);
      const settings = await h.host.registry(SessionSettings, context);
      await until(
        settings,
        (value) => value?.known === true && value.main === key,
        within("steer main", context),
      );
      await delay(150);
      assert.deepEqual(await steerCalls(log), []);

      await submit("new steer", "steer");
      const calls = await poll(async () => {
        const found = await steerCalls(log);
        return found.length > 0 ? found : undefined;
      }, "the host steer signal");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.sessionId, provider.sessionId);
      const folder = dirname(calls[0]!.cwd);
      assert.equal(basename(calls[0]!.cwd).startsWith("work-"), true);
      assert.equal(
        folder.startsWith(join(tmpdir(), "pi-roam-vibe-acp-")),
        true,
      );
      assert.equal(before.has(basename(folder)), false);

      await submit("new followUp", "followUp");
      await delay(150);
      assert.equal((await steerCalls(log)).length, 1);
      release?.();
      await (await open.durable.submission(first, context))!.wait(context);
      assert.equal((await steerCalls(log)).length, 1);
    } finally {
      release?.();
      await h.close(context);
    }
  } finally {
    await server.close(context);
  }
});
