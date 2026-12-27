// Signal-only steering observation for the session's main Vibe conversation.
import {
  BACKGROUND_CONTEXT,
  type Context,
  reportError,
} from "@earendil-works/pi-roam/v1";
import {
  conversationId,
  type ConversationKey,
} from "@earendil-works/pi-roam/v1/harness";
import type {
  ConversationView,
  InboxState,
  Observation,
  ProviderState,
  WatchCall,
  WatchEnd,
} from "@earendil-works/pi-roam/v1/worker";
import type {
  OpenHarness,
  SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";

export type SteerObserver = {
  close(): void;
  sync(
    settings: SessionSettings | undefined | null,
    harness: OpenHarness | undefined,
  ): void;
};

type InboxIdentity = {
  readonly id: string | number;
  readonly mode: unknown;
};

type SteerAttachment = {
  attached: boolean;
  detached: boolean;
  draining: boolean;
  ended: boolean;
  readonly harness: OpenHarness;
  initialValue: ConversationView | undefined;
  initialized: boolean;
  readonly main: ConversationKey;
  observation: Observation<ConversationView> | undefined;
  providerId: string | undefined;
  providerInitialized: boolean;
  readonly queue: ConversationView[];
  scheduled: boolean;
  readonly seen: Set<string | number>;
};

/**
 * Signals new steer items for one main conversation, without reading or delivering their content. The optional fork
 * method owns the active-turn phase check and final delivery; this observer only supplies its cwd and provider id.
 */
export function createSteerObserver(
  cwd: string,
  notify: ((cwd: string, sessionId: string) => void) | undefined,
  context: Context = BACKGROUND_CONTEXT,
): SteerObserver {
  if (notify === undefined) {
    const noop = () => undefined;
    return { close: noop, sync: noop };
  }
  const send = notify;
  let closed = false;
  let current: SteerAttachment | undefined;

  const isCurrent = (attachment: SteerAttachment): boolean =>
    !closed && current === attachment && !attachment.detached;

  const report = (error: unknown): void => {
    if (!closed) {
      reportError("andornaut.vibe-acp: steer observer stopped", error, context);
    }
  };

  function detachObservation(attachment: SteerAttachment): void {
    const observation = attachment.observation;
    attachment.observation = undefined;
    if (observation === undefined) {
      return;
    }
    try {
      observation.detach();
    } catch (error) {
      report(error);
    }
  }

  function detach(): void {
    const attachment = current;
    current = undefined;
    if (attachment === undefined) {
      return;
    }
    attachment.detached = true;
    attachment.queue.length = 0;
    attachment.initialValue = undefined;
    attachment.seen.clear();
    detachObservation(attachment);
  }

  function stop(attachment: SteerAttachment): boolean {
    if (!isCurrent(attachment) || attachment.ended) {
      return false;
    }
    attachment.ended = true;
    attachment.queue.length = 0;
    attachment.initialValue = undefined;
    attachment.seen.clear();
    return true;
  }

  function stopFromCallback(attachment: SteerAttachment): boolean {
    if (!stop(attachment)) {
      return false;
    }
    // Durable observer callbacks only record work. Detach just after the callback, never inline in its commit.
    queueMicrotask(() => detachObservation(attachment));
    return true;
  }

  function fail(attachment: SteerAttachment, error: unknown): void {
    if (stop(attachment)) {
      detachObservation(attachment);
      report(error);
    }
  }

  function schedule(attachment: SteerAttachment): void {
    if (
      attachment.scheduled ||
      !attachment.attached ||
      attachment.ended ||
      !isCurrent(attachment)
    ) {
      return;
    }
    attachment.scheduled = true;
    queueMicrotask(() => {
      attachment.scheduled = false;
      drain(attachment);
    });
  }

  function attach(
    main: ConversationKey,
    harness: OpenHarness,
    providerId?: string,
    providerInitialized = false,
  ): void {
    detach();
    if (closed || harness.closing) {
      return;
    }
    const attachment: SteerAttachment = {
      attached: false,
      detached: false,
      draining: false,
      ended: false,
      harness,
      initialValue: undefined,
      initialized: false,
      main,
      observation: undefined,
      providerId,
      providerInitialized,
      queue: [],
      scheduled: false,
      seen: new Set(),
    };
    current = attachment;
    let pending: Promise<Observation<ConversationView>>;
    try {
      pending = harness.durable.observeConversation(
        conversationId(main),
        {
          advance: (call: WatchCall<ConversationView>) => {
            if (call.kind === "failed") {
              if (stopFromCallback(attachment)) {
                queueMicrotask(() => report(call.error));
              }
              return;
            }
            if (
              call.kind !== "value" ||
              attachment.ended ||
              !isCurrent(attachment)
            ) {
              return;
            }
            // Durable permits calls before the attachment promise resolves. Record them in order; never call Durable
            // or deliver content from this callback.
            attachment.queue.push(call.value);
            schedule(attachment);
          },
          end: (end: WatchEnd) => {
            if (!stopFromCallback(attachment)) {
              return;
            }
            if (end.kind === "failed" || end.kind === "listener_error") {
              queueMicrotask(() => report(end.error));
            }
          },
        },
        context,
        { max: 2, min: 1 },
      );
    } catch (error) {
      fail(attachment, error);
      return;
    }
    void pending.then(
      (observation) => {
        if (!isCurrent(attachment) || attachment.ended) {
          try {
            observation.detach();
          } catch (error) {
            report(error);
          }
          return;
        }
        attachment.observation = observation;
        // Observation.value is the attachment revision; early advance calls apply after it.
        attachment.initialValue = observation.value;
        attachment.attached = true;
        schedule(attachment);
      },
      (error: unknown) => fail(attachment, error),
    );
  }

  function processView(
    attachment: SteerAttachment,
    view: ConversationView,
  ): boolean {
    if (!isCurrent(attachment) || attachment.ended) {
      return false;
    }
    const providerId = providerSessionId(view);
    if (
      attachment.providerInitialized &&
      providerId !== attachment.providerId
    ) {
      // The new attachment seeds its first inbox as backlog. This avoids attributing an old queue to a new provider.
      attach(attachment.main, attachment.harness, providerId, true);
      return false;
    }
    const items = inboxItems(view);
    if (items === undefined) {
      // An absent or malformed inbox does not initialize the attachment.
      return true;
    }
    if (!attachment.initialized) {
      attachment.initialized = true;
      attachment.providerInitialized = true;
      attachment.providerId = providerId;
      for (const item of items) {
        const id = inboxId(item);
        if (id !== undefined) {
          attachment.seen.add(id);
        }
      }
      return true;
    }
    if (providerId === undefined) {
      // No signal is safe without a provider identity. Remember the ids so a later view cannot release them early.
      for (const item of items) {
        const id = inboxId(item);
        if (id !== undefined) {
          attachment.seen.add(id);
        }
      }
      return true;
    }
    for (const item of items) {
      if (!isCurrent(attachment) || attachment.ended) {
        return false;
      }
      const id = inboxId(item);
      if (id === undefined || attachment.seen.has(id)) {
        continue;
      }
      attachment.seen.add(id);
      if (item.mode !== "steer") {
        continue;
      }
      try {
        send(cwd, providerId);
      } catch (error) {
        fail(attachment, error);
        return false;
      }
    }
    return isCurrent(attachment) && !attachment.ended;
  }

  function drain(attachment: SteerAttachment): void {
    if (
      !attachment.attached ||
      attachment.draining ||
      attachment.ended ||
      !isCurrent(attachment)
    ) {
      return;
    }
    attachment.draining = true;
    try {
      // Seed the initial value first, then replay early advances in arrival order.
      if (!attachment.initialized && attachment.initialValue !== undefined) {
        const initial = attachment.initialValue;
        attachment.initialValue = undefined;
        if (!processView(attachment, initial)) {
          return;
        }
      }
      while (
        isCurrent(attachment) &&
        !attachment.ended &&
        attachment.queue.length > 0
      ) {
        const next = attachment.queue.shift();
        if (next === undefined) {
          break;
        }
        if (!processView(attachment, next)) {
          return;
        }
      }
    } catch (error) {
      fail(attachment, error);
    } finally {
      attachment.draining = false;
      if (
        isCurrent(attachment) &&
        !attachment.ended &&
        attachment.queue.length > 0
      ) {
        schedule(attachment);
      }
    }
  }

  function sync(
    settings: SessionSettings | undefined | null,
    harness: OpenHarness | undefined,
  ): void {
    if (closed) {
      return;
    }
    const main =
      settings?.known === true && !settings.ended ? settings.main : undefined;
    if (main === undefined || harness?.closing !== false) {
      detach();
      return;
    }
    // An ended or failed attachment stays dormant for this identity. Only a real identity change attaches again.
    if (current?.main === main && current.harness === harness) {
      return;
    }
    attach(main, harness);
  }

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    detach();
  }

  return { close, sync };
}

function providerSessionId(view: ConversationView): string | undefined {
  const provider = view.docs["pi.provider"] as ProviderState | undefined;
  return typeof provider?.sessionId === "string" &&
    provider.sessionId.length > 0
    ? provider.sessionId
    : undefined;
}

function inboxItems(
  view: ConversationView,
): readonly InboxIdentity[] | undefined {
  const inbox = view.docs["pi.inbox"] as InboxState | undefined;
  if (inbox === undefined) {
    return undefined;
  }
  return Array.isArray(inbox.items)
    ? (inbox.items as readonly InboxIdentity[])
    : undefined;
}

function inboxId(item: InboxIdentity): string | number | undefined {
  if (typeof item.id === "string") {
    return item.id.length > 0 ? item.id : undefined;
  }
  return typeof item.id === "number" && Number.isSafeInteger(item.id)
    ? item.id
    : undefined;
}
