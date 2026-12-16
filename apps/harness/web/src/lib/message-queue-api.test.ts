import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_SESSION_ENDED, configureAppActivity, forgetAppGrant, renewAppActivity } from "@hosty-sdk/app/browser-auth";
import { commandMessageQueue, getMessageQueue, uploadQueueAttachment, type MessageQueue, type QueueCommandInput } from "./message-queue-api";

const queue: MessageQueue = { version: 1, revision: 1, ownerId: "owner", installationId: "installation",
  entries: [], paused: false, updatedAt: "2026-12-01T00:00:00Z" };
const input: QueueCommandInput = { requestId: "request", expectedRevision: 0,
  command: { type: "enqueue", entryId: "entry", text: "Draft", attachments: [] } };
const reply = { queue, result: { revision: 1, entryId: "entry" } };

const popup = { close: vi.fn() };
const open = vi.fn<(url: string) => typeof popup>().mockReturnValue(popup);
const fetcher = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>();
let browser: EventTarget;
let cleanup: () => void;

beforeEach(() => {
  open.mockClear();
  fetcher.mockReset();
  browser = Object.assign(new EventTarget(), {
    location: new URL("http://queue.localhost/assistant/"), open, setTimeout, clearTimeout,
  });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("navigator", { userActivation: { isActive: false } });
  vi.stubGlobal("fetch", fetcher);
  cleanup = configureAppActivity({
    appAuthProtocol: 1,
    openUrl: "http://core.localhost/api/apps/harness/open?redirectUri=http%3A%2F%2Fqueue.localhost%2Fassistant%2F",
    exchangeCode: async () => ({ accessToken: "renewed-grant" }),
    validateSession: async () => true,
  });
});

afterEach(() => { cleanup(); forgetAppGrant(); vi.unstubAllGlobals(); });

async function finishSignIn() {
  const renewal = renewAppActivity();
  const url = new URL(open.mock.calls[0]![0]);
  browser.dispatchEvent(Object.assign(new Event("message"), {
    origin: url.origin, source: popup,
    data: { type: "hosty:app-auth-code", state: url.searchParams.get("state"), code: "one-use-code" },
  }));
  await renewal;
}

it("ends a composer submission when the SDK requires sign-in and only replays after explicit Send", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ code: "unauthorized", message: "Hosty identity required." }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(reply));
  const caller = new AbortController();
  await expect(commandMessageQueue("chat", input, caller.signal)).rejects.toMatchObject({
    code: "reauth_required", status: 401,
  });
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(caller.signal.aborted).toBe(false);
  await finishSignIn();
  expect(fetcher).toHaveBeenCalledOnce();

  await expect(commandMessageQueue("chat", input, caller.signal)).resolves.toEqual(reply);
  expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[0]?.[1]?.body);
  expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer renewed-grant");
});

it("keeps the normal SDK recovery path for a queue read without a submission signal", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ code: "unauthorized" }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(queue));
  const sessionEnded = new Promise<void>(resolve => browser.addEventListener(APP_SESSION_ENDED, () => resolve(), { once: true }));
  const pending = getMessageQueue("chat");
  await sessionEnded;
  expect(fetcher).toHaveBeenCalledOnce();
  await finishSignIn();
  await expect(pending).resolves.toEqual(queue);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("propagates the caller's timeout to a pending attachment upload", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  fetcher.mockImplementation((_url, request) => new Promise((_resolve, reject) => {
    const signal = request!.signal!;
    started.resolve(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const caller = new AbortController();
  const timeout = new DOMException("Upload timed out", "TimeoutError");
  const failed = expect(uploadQueueAttachment("chat", "upload", "file.txt", new Blob(["bytes"]), caller.signal)).rejects.toBe(timeout);
  const transport = await started.promise;
  caller.abort(timeout);
  await failed;
  expect(transport.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("cancels reading an enqueue acknowledgement when the response body stalls after headers", async () => {
  const reading = Promise.withResolvers<AbortSignal>();
  fetcher.mockImplementationOnce(async (_url, request) => {
    const signal = request!.signal!;
    const response = Response.json(reply);
    vi.spyOn(response, "json").mockImplementation(() => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      reading.resolve(signal);
    }));
    return response;
  });
  const caller = new AbortController();
  const timeout = new DOMException("Acknowledgement timed out", "TimeoutError");
  const failed = expect(commandMessageQueue("chat", input, caller.signal)).rejects.toBe(timeout);
  const transport = await reading.promise;
  caller.abort(timeout);
  await failed;
  expect(transport.aborted).toBe(true);
});
