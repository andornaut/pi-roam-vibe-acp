// Unit tests for signal-only steering observation and attachment lifecycle.
import assert from "node:assert/strict";
import { it } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type {
  ConversationView,
  Observation,
  Observer,
  WatchEnd,
} from "@earendil-works/pi-roam/v1/worker";
import type {
  OpenHarness,
  SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";

import { createSteerObserver } from "../steer-observer.ts";

const CWD = "/temporary/work";

type FakeAttachment = {
  readonly id: number;
  detached: boolean;
  advanceCalls: number;
  endCalls: number;
  advance(value: ConversationView): void;
  end(end: WatchEnd): void;
  reject(error: unknown): void;
  resolve(value: ConversationView): void;
};

type TestInboxItem = {
  readonly id: number;
  readonly mode: "steer" | "followUp" | "write";
  readonly content?: unknown;
  readonly entry?: unknown;
};

function fakeHarness(): { attachments: FakeAttachment[]; open: OpenHarness } {
  const attachments: FakeAttachment[] = [];
  const open = {
    closing: false,
    durable: {
      observeConversation: (
        id: number,
        observer: Observer<ConversationView>,
      ) => {
        let resolvePromise!: (value: Observation<ConversationView>) => void;
        let rejectPromise!: (error: unknown) => void;
        const promise = new Promise<Observation<ConversationView>>(
          (resolve, reject) => {
            resolvePromise = resolve;
            rejectPromise = reject;
          },
        );
        const attachment: FakeAttachment = {
          id,
          detached: false,
          advanceCalls: 0,
          endCalls: 0,
          advance: (value) => {
            if (attachment.detached) {
              return;
            }
            attachment.advanceCalls += 1;
            observer.advance(
              { kind: "value", ops: [], retired: false, value },
              BACKGROUND_CONTEXT,
            );
          },
          end: (end) => {
            if (attachment.detached) {
              return;
            }
            attachment.endCalls += 1;
            observer.end(end);
          },
          reject: (error) => rejectPromise(error),
          resolve: (value) => {
            resolvePromise({
              value,
              detach: () => {
                attachment.detached = true;
              },
            });
          },
        };
        attachments.push(attachment);
        return promise;
      },
    },
  } as unknown as OpenHarness;
  return { attachments, open };
}

function settings(main: string): SessionSettings {
  return {
    known: true,
    ended: false,
    main,
    model: null,
    location: null,
    conversations: new Map(),
  } as unknown as SessionSettings;
}

function view(
  providerId: string | undefined,
  items: readonly TestInboxItem[] = [],
): ConversationView {
  return {
    docs: {
      "pi.inbox": { items },
      ...(providerId === undefined
        ? {}
        : { "pi.provider": { sessionId: providerId } }),
    },
  } as unknown as ConversationView;
}

function viewWithoutInbox(providerId: string): ConversationView {
  return {
    docs: { "pi.provider": { sessionId: providerId } },
  } as unknown as ConversationView;
}

function item(
  id: number,
  mode: TestInboxItem["mode"],
  text = `message-${id}`,
): TestInboxItem {
  return { id, mode, content: { text } };
}

function recorder(): {
  calls: unknown[][];
  notify: (...args: unknown[]) => void;
} {
  const calls: unknown[][] = [];
  return {
    calls,
    notify: (...args: unknown[]) => {
      calls.push(args);
    },
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

it("ignores initial backlog, followUp and write items, and signals only new steer ids", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  assert.equal(attachments.length, 1);
  attachments[0]!.resolve(
    view("provider-1", [
      item(1, "steer"),
      item(2, "followUp"),
      item(3, "write"),
    ]),
  );
  await flush();
  assert.deepEqual(calls, []);

  attachments[0]!.advance(
    view("provider-1", [
      item(1, "steer"),
      item(2, "followUp"),
      item(3, "write"),
      item(4, "followUp"),
      item(5, "write"),
      item(6, "steer"),
    ]),
  );
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);

  attachments[0]!.advance(view("provider-1", [item(6, "steer")]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});

it("deduplicates by item id rather than by repeated message content", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.resolve(view("provider-1"));
  await flush();

  attachments[0]!.advance(view("provider-1", [item(1, "steer", "same")]));
  await flush();
  attachments[0]!.advance(view("provider-1", [item(1, "steer", "same")]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);

  attachments[0]!.advance(view("provider-1", [item(2, "steer", "same")]));
  await flush();
  assert.deepEqual(calls, [
    [CWD, "provider-1"],
    [CWD, "provider-1"],
  ]);
  steer.close();
});

it("reattaches and reseeds backlog when the main conversation changes", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.resolve(view("provider-1", [item(1, "steer")]));
  await flush();

  steer.sync(settings("2"), open);
  assert.equal(attachments.length, 2);
  assert.equal(attachments[0]!.detached, true);
  assert.equal(attachments[1]!.id, 2);
  attachments[1]!.resolve(view("provider-1", [item(1, "steer")]));
  await flush();
  assert.deepEqual(calls, []);

  attachments[0]!.advance(view("provider-1", [item(3, "steer")]));
  attachments[1]!.advance(
    view("provider-1", [item(1, "steer"), item(2, "steer")]),
  );
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});

it("reattaches when the harness changes and ignores the old harness", async () => {
  const first = fakeHarness();
  const second = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), first.open);
  first.attachments[0]!.resolve(view("provider-1"));
  await flush();

  steer.sync(settings("1"), second.open);
  assert.equal(second.attachments.length, 1);
  assert.equal(first.attachments[0]!.detached, true);
  second.attachments[0]!.resolve(view("provider-1", [item(1, "steer")]));
  await flush();
  first.attachments[0]!.advance(view("provider-1", [item(2, "steer")]));
  second.attachments[0]!.advance(
    view("provider-1", [item(1, "steer"), item(3, "steer")]),
  );
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});

it("reattaches when the provider id changes and does not notify for the new backlog", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.resolve(view("provider-1"));
  await flush();

  attachments[0]!.advance(view("provider-2", [item(1, "steer")]));
  await flush();
  assert.equal(attachments.length, 2);
  assert.equal(attachments[0]!.detached, true);
  attachments[1]!.resolve(view("provider-2", [item(1, "steer")]));
  await flush();
  assert.deepEqual(calls, []);

  attachments[1]!.advance(
    view("provider-2", [item(1, "steer"), item(2, "steer")]),
  );
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-2"]]);
  steer.close();
});

it("handles early advances and attachment races without duplicate signals", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.advance(view("provider-1", [item(1, "steer")]));

  steer.sync(settings("2"), open);
  assert.equal(attachments.length, 2);
  attachments[0]!.resolve(view("provider-1"));
  await flush();
  assert.equal(attachments[0]!.detached, true);
  assert.deepEqual(calls, []);

  attachments[1]!.advance(view("provider-2", [item(2, "steer")]));
  attachments[1]!.resolve(view("provider-2"));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-2"]]);
  attachments[1]!.advance(view("provider-2", [item(2, "steer")]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-2"]]);
  steer.close();
});

it("detaches on close and ignores late attachment and callbacks", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.advance(view("provider-1", [item(1, "steer")]));
  steer.close();
  attachments[0]!.resolve(view("provider-1", [item(1, "steer")]));
  await flush();
  assert.equal(attachments[0]!.detached, true);
  assert.deepEqual(calls, []);

  attachments[0]!.advance(view("provider-1", [item(2, "steer")]));
  steer.sync(settings("2"), open);
  await flush();
  assert.equal(attachments.length, 1);
  assert.deepEqual(calls, []);
});

it("keeps an ended observer dormant until the identity changes", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.resolve(view("provider-1"));
  await flush();

  attachments[0]!.end({ kind: "failed", error: new Error("stop") });
  await flush();
  steer.sync(settings("1"), open);
  await flush();
  assert.equal(attachments.length, 1);
  assert.deepEqual(calls, []);

  steer.sync(settings("2"), open);
  assert.equal(attachments.length, 2);
  steer.close();
});

it("does not attach when the fork method is absent", () => {
  const { attachments, open } = fakeHarness();
  const steer = createSteerObserver(CWD, undefined);
  steer.sync(settings("1"), open);
  assert.equal(attachments.length, 0);
  steer.close();
});

it("passes only cwd and provider id and never reads inbox content", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.resolve(view("provider-1"));
  await flush();

  const contentItem: TestInboxItem = {
    id: 1,
    mode: "steer",
    get content(): never {
      throw new Error("content must not be read");
    },
    get entry(): never {
      throw new Error("entry must not be read");
    },
  };
  attachments[0]!.advance(view("provider-1", [contentItem]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});

it("does not retry a rejected attachment for the same identity", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  attachments[0]!.reject(new Error("attachment failed"));
  await flush();
  steer.sync(settings("1"), open);
  await flush();
  assert.equal(attachments.length, 1);
  assert.deepEqual(calls, []);

  steer.sync(settings("2"), open);
  assert.equal(attachments.length, 2);
  steer.close();
});

it("detaches the old observer before a hot-reload replacement attaches", async () => {
  const first = fakeHarness();
  const second = fakeHarness();
  const oldRecorder = recorder();
  const oldSteer = createSteerObserver(CWD, oldRecorder.notify);
  oldSteer.sync(settings("1"), first.open);
  first.attachments[0]!.resolve(view("provider-1"));
  await flush();

  oldSteer.close();
  assert.equal(first.attachments[0]!.detached, true);

  const newRecorder = recorder();
  const newSteer = createSteerObserver(CWD, newRecorder.notify);
  newSteer.sync(settings("1"), second.open);
  second.attachments[0]!.resolve(view("provider-2"));
  await flush();
  first.attachments[0]!.advance(view("provider-1", [item(1, "steer")]));
  second.attachments[0]!.advance(view("provider-2", [item(2, "steer")]));
  await flush();
  assert.deepEqual(oldRecorder.calls, []);
  assert.deepEqual(newRecorder.calls, [[CWD, "provider-2"]]);
  newSteer.close();
});

it("processes the initial value before early advances without losing a new steer", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  const attachment = attachments[0]!;
  attachment.advance(view("provider-1", [item(1, "steer"), item(2, "steer")]));
  attachment.resolve(view("provider-1", [item(1, "steer")]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);

  attachment.advance(view("provider-1", [item(1, "steer"), item(2, "steer")]));
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});

it("detaches and silences callbacks when the notifier throws", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { attachments, open } = fakeHarness();
  let calls = 0;
  const steer = createSteerObserver(CWD, () => {
    calls += 1;
    throw new Error("notifier failed");
  });
  steer.sync(settings("1"), open);
  const attachment = attachments[0]!;
  attachment.resolve(view("provider-1"));
  await flush();
  attachment.advance(view("provider-1", [item(1, "steer")]));
  await flush();
  assert.equal(calls, 1);
  assert.equal(attachment.detached, true);

  const advanceCalls = attachment.advanceCalls;
  const endCalls = attachment.endCalls;
  attachment.advance(view("provider-1", [item(2, "steer")]));
  attachment.end({ kind: "failed", error: new Error("late callback") });
  await flush();
  assert.equal(attachment.advanceCalls, advanceCalls);
  assert.equal(attachment.endCalls, endCalls);
  assert.equal(calls, 1);

  steer.sync(settings("1"), open);
  await flush();
  assert.equal(attachments.length, 1);
  steer.close();
});

it("waits for an inbox document before classifying backlog", async () => {
  const { attachments, open } = fakeHarness();
  const { calls, notify } = recorder();
  const steer = createSteerObserver(CWD, notify);
  steer.sync(settings("1"), open);
  const attachment = attachments[0]!;
  attachment.resolve(viewWithoutInbox("provider-1"));
  await flush();
  assert.deepEqual(calls, []);

  attachment.advance(
    view("provider-1", [item(1, "steer"), item(2, "followUp")]),
  );
  await flush();
  assert.deepEqual(calls, []);

  attachment.advance(
    view("provider-1", [
      item(1, "steer"),
      item(2, "followUp"),
      item(3, "steer"),
    ]),
  );
  await flush();
  assert.deepEqual(calls, [[CWD, "provider-1"]]);
  steer.close();
});
