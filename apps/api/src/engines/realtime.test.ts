import { describe, expect, it } from "vitest";
import type { Env } from "../env.js";
import { pullForActor, pushToActor } from "./realtime.js";
import { appendEvent, emptyChannel, pullSince, UserChannel } from "./user-channel.js";

// `realtime` was the one module with no test at all, and its engine builds a Durable Object name
// from two strings. A name built by joining identifiers with a separator is only an identity if the
// separator cannot occur inside them: "a:b" + "c" and "a" + "b:c" both become "a:b:c", which is one
// channel for two different actors — in the worst case, two different tenants.

interface Fake {
  env: Env;
  /** Channel name -> the calls that reached it. */
  channels: Map<string, { pushes: string[]; pulls: number[] }>;
}

function fake(): Fake {
  const channels = new Map<string, { pushes: string[]; pulls: number[] }>();
  const channel = (name: string) => {
    if (!channels.has(name)) channels.set(name, { pushes: [], pulls: [] });
    return channels.get(name)!;
  };
  const env = {
    REALTIME: {
      idFromName: (name: string) => name,
      get: (name: string) =>
        ({
          push: async (type: string) => {
            channel(name).pushes.push(type);
            return { id: 0 };
          },
          pull: async (since: number) => {
            channel(name).pulls.push(since);
            return [];
          }
        }) as never
    }
  } as unknown as Env;
  return { env, channels };
}

describe("a channel id is an identity, not a concatenation", () => {
  it("does not let a colliding pair of ids share one channel", async () => {
    const { env, channels } = fake();
    await pushToActor(env, "a:b", "c", "one", 1, 0);
    await pushToActor(env, "a", "b:c", "two", 2, 0);
    // Two distinct (tenant, actor) pairs. If the name is `tenant + ":" + actor`, these are one
    // channel and the second actor reads the first's notification — across tenants.
    expect(channels.size).toBe(2);
  });

  it("keeps the same actor id apart in two tenants", async () => {
    const { env, channels } = fake();
    await pushToActor(env, "tn_1", "usr_1", "x", 1, 0);
    await pushToActor(env, "tn_2", "usr_1", "x", 1, 0);
    expect(channels.size).toBe(2);
  });

  it("gives one actor in one tenant exactly one channel", async () => {
    const { env, channels } = fake();
    await pushToActor(env, "tn_1", "usr_1", "x", 1, 0);
    await pushToActor(env, "tn_1", "usr_1", "y", 2, 0);
    expect(channels.size).toBe(1);
    expect([...channels.values()][0]!.pushes).toEqual(["x", "y"]);
  });

  it("passes the caller's cursor through untouched", async () => {
    const { env, channels } = fake();
    await pullForActor(env, "tn_1", "usr_1", 7);
    expect([...channels.values()][0]!.pulls).toEqual([7]);
  });

  it("is a no-op when the binding is absent, rather than a crash", async () => {
    const bare = {} as Env;
    await expect(pushToActor(bare, "tn", "usr", "x", 1, 0)).resolves.toBeUndefined();
    await expect(pullForActor(bare, "tn", "usr", 0)).resolves.toEqual([]);
  });
});

describe("the channel buffer", () => {
  const at = (n: number) => 1_700_000_000_000 + n;

  it("numbers events from zero and in order", () => {
    let state = emptyChannel();
    const ids = [0, 1, 2].map((n) => {
      state = appendEvent(state, "tick", { n }, at(n));
      return state.recent.at(-1)!.id;
    });
    expect(ids).toEqual([0, 1, 2]);
    expect(state.nextId).toBe(3);
  });

  it("returns only what the reader has not seen", () => {
    let state = emptyChannel();
    for (let n = 0; n < 5; n++) state = appendEvent(state, "tick", { n }, at(n));
    expect(pullSince(state, 2).map((e) => e.id)).toEqual([3, 4]);
    expect(pullSince(state, -1)).toHaveLength(5);
    expect(pullSince(state, 4)).toEqual([]);
  });

  it("keeps the last 200 and drops the oldest, so a reconnect cannot grow it forever", () => {
    let state = emptyChannel();
    for (let n = 0; n < 250; n++) state = appendEvent(state, "tick", { n }, at(n));
    expect(state.recent).toHaveLength(200);
    expect(state.recent[0]!.id).toBe(50);
    expect(state.nextId).toBe(250);
    // The ids stay true even though the buffer has moved on: everything after the cursor that is
    // still held, and nothing before it.
    const after = pullSince(state, 60);
    expect(after[0]!.id).toBe(61);
    expect(after.at(-1)!.id).toBe(249);
    expect(after).toHaveLength(249 - 61 + 1);
  });
});

describe("the Durable Object behind the channel", () => {
  // The engine's functions are pure; the promise the module makes is that a reader who loses the
  // connection and comes back still sees what was pushed while it was away. That is storage, not
  // arithmetic, so it is asserted through the object that persists it.
  function storage(): { ctx: never; store: Map<string, unknown> } {
    const store = new Map<string, unknown>();
    const ctx = {
      storage: {
        get: async (k: string) => store.get(k),
        put: async (k: string, v: unknown) => {
          store.set(k, v);
        }
      }
    };
    return { ctx: ctx as never, store };
  }

  it("numbers pushes from zero and keeps every one of them", async () => {
    const { ctx } = storage();
    const channel = new UserChannel(ctx, {} as never);
    expect(await channel.push("export.ready", { id: "ex_1" }, 10)).toEqual({ id: 0 });
    expect(await channel.push("brief.ready", { id: "br_1" }, 11)).toEqual({ id: 1 });
    const events = await channel.pull(-1);
    expect(events.map((e) => e.type)).toEqual(["export.ready", "brief.ready"]);
    expect(events.map((e) => e.id)).toEqual([0, 1]);
  });

  it("still has them after the object is evicted and reloaded", async () => {
    const { ctx, store } = storage();
    await new UserChannel(ctx, {} as never).push("export.ready", { id: "ex_1" }, 10);
    // A fresh instance over the same storage is what a reconnect actually meets.
    const reloaded = new UserChannel(ctx, {} as never);
    expect(await reloaded.pull(-1)).toHaveLength(1);
    expect(store.get("state")).toBeDefined();
  });

  it("serves only what the reader has not seen after the reload", async () => {
    const { ctx } = storage();
    await new UserChannel(ctx, {} as never).push("a", {}, 1);
    const reloaded = new UserChannel(ctx, {} as never);
    expect(await reloaded.pull(0)).toEqual([]);
  });
});
