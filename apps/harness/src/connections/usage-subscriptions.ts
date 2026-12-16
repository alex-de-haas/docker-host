import type { ConnectionService } from "./service.js";
import { absentUsage, type ProviderUsage } from "../harness/provider-usage.js";

// Providers guard native refreshes for one minute. Sample twice per window to pick up
// account events and access changes between refreshes.
const SAMPLE_INTERVAL_MS = 30_000;

type Listener = (usage: ProviderUsage) => void;
type Subscription = {
  listeners: Map<Listener, { read: () => Promise<ProviderUsage>; previous?: string }>;
  sample: () => Promise<void>;
  timer: ReturnType<typeof setInterval>;
};

/** Shares quota sampling among subscribers using the same authority and connection. */
export class UsageSubscriptions {
  private entries = new Map<string, Subscription>();
  constructor(private readonly connections: Pick<ConnectionService, "usage">) {}

  subscribe(id: string, listener: Listener, scope = "", readUsage?: () => Promise<ProviderUsage>) {
    const key = JSON.stringify([scope, id]);
    let entry = this.entries.get(key);
    if (!entry) {
      const listeners: Subscription["listeners"] = new Map();
      let reading = false;
      const sample = async () => {
        // Each read captures its ticket deadline. Use a listener that is still subscribed.
        const subscriber = listeners.values().next().value;
        if (reading || !subscriber) return;
        reading = true;
        try {
          const value = await subscriber.read().catch(() => absentUsage());
          if (this.entries.get(key)?.listeners !== listeners) return;
          const encoded = JSON.stringify(value);
          for (const [send, recipient] of listeners) {
            if (recipient.previous === encoded) continue;
            recipient.previous = encoded;
            send(value);
          }
        } finally { reading = false; }
      };
      const timer = setInterval(sample, SAMPLE_INTERVAL_MS);
      timer.unref();
      entry = { listeners, sample, timer };
      this.entries.set(key, entry);
    }
    entry.listeners.set(listener, { read: readUsage ?? (() => this.connections.usage(id, false)) });
    // Joining after a role or account change must not replay the last authorized observation.
    void entry.sample();
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size) return;
      clearInterval(entry.timer);
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
  }
  close() {
    for (const entry of this.entries.values()) clearInterval(entry.timer);
    this.entries.clear();
  }
}
