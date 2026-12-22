/**
 * Drives the real page the way a user would, with sign-in and the API faked.
 */
import React, { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Home from "../app/page";
import { Bookmark } from "../app/types";

// ── Fakes ────────────────────────────────────────────────────────────────────

// The real hooks return the same objects on every render, so these must too:
// effects that depend on them would otherwise run forever.
const auth = vi.hoisted(() => ({ userId: "alice", getToken: async () => "token", user: { fullName: "Test User" } }));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ ...auth, isSignedIn: true }),
  useUser: () => ({ user: auth.user, isLoaded: true }),
  Show: ({ when, children }: { when: string; children: React.ReactNode }) => (when === "signed-in" ? children : null),
  UserButton: () => null,
  SignInButton: () => null,
}));

const item = (id: number, title: string, extra: Partial<Bookmark> = {}): Bookmark => ({
  id, title, url: `https://example.com/${id}`, summary: `About ${title}`, category: "Tech",
  created_at: "2026-01-01T00:00:00Z", status: "completed", tags: ["saved"], source_type: "url", ...extra,
});

type Reply = { status?: number; body: unknown };
type Handler = (url: URL, init: RequestInit) => Reply | Promise<Reply>;

let library: Bookmark[];
let calls: string[];
let handlers: Record<string, Handler>;

/** Requests made to one endpoint, e.g. count("GET /bookmarks"). */
const count = (endpoint: string) => calls.filter(c => c === endpoint).length;

function deferred() {
  let resolve!: (reply: Reply) => void;
  return { promise: new Promise<Reply>(r => { resolve = r; }), resolve };
}

/** Just enough XMLHttpRequest for an upload, finished by hand from the test. */
class FakeUpload {
  static all: FakeUpload[] = [];
  upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  status = 0;
  responseText = "";
  open() {}
  setRequestHeader() {}
  send() { FakeUpload.all.push(this); }
  progress(percent: number) { this.upload.onprogress?.({ lengthComputable: true, loaded: percent, total: 100 }); }
  finish(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

const setScreen = (width: number, height: number) => {
  Object.assign(window, { innerWidth: width, innerHeight: height });
  fireEvent(window, new Event("resize"));
};

beforeEach(() => {
  setScreen(1366, 768);
  auth.userId = "alice";
  library = [item(1, "React docs", { tags: ["react"] }), item(2, "Postgres guide", { tags: ["sql"] })];
  calls = [];
  FakeUpload.all = [];
  handlers = {
    "GET /bookmarks": () => ({ body: library }),
    "GET /stats": () => ({ body: { total: library.length, archived: 0, recent_30d: 0, category_count: 1, categories: [] } }),
    "GET /bookmarks/:id/related": () => ({ body: [] }),
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const endpoint = `${init.method ?? "GET"} ${url.pathname.replace(/\d+/, ":id")}`;
    calls.push(endpoint);
    if (!handlers[endpoint]) throw new Error(`Unexpected request: ${endpoint}`);
    const { status = 200, body } = await handlers[endpoint](url, init);
    init.signal?.throwIfAborted();
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal("XMLHttpRequest", FakeUpload);
  // Node has its own localStorage global, which hides the simulated browser's
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const card = (title: string) => screen.queryByRole("heading", { level: 3, name: title });
const panel = (title: string) => screen.queryByRole("heading", { level: 2, name: title });
const searchBox = () => screen.getByPlaceholderText(/search your vault by meaning/i);
const type = (text: string) => fireEvent.change(searchBox(), { target: { value: text } });

async function open() {
  const view = render(<Home />);
  await waitFor(() => expect(card("React docs")).toBeTruthy());
  return view;
}

// ── Loading ──────────────────────────────────────────────────────────────────

test("the vault loads once when the app opens", async () => {
  await open();
  await new Promise(r => setTimeout(r, 400)); // longer than the search delay
  expect(count("GET /bookmarks")).toBe(1);
});

test("a failed load says so and can be retried", async () => {
  handlers["GET /bookmarks"] = () => ({ status: 500, body: {} });
  render(<Home />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Nothing in your vault has been deleted");
  expect(screen.queryByText("Your vault is empty.")).toBeNull();

  handlers["GET /bookmarks"] = () => ({ body: library });
  await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(card("React docs")).toBeTruthy());
});

test("coming back to the tab shows items saved elsewhere, without blanking the grid", async () => {
  await open();
  const reply = deferred();
  handlers["GET /bookmarks"] = () => reply.promise;
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  fireEvent.focus(window);
  await waitFor(() => expect(count("GET /bookmarks")).toBe(2));
  expect(card("React docs")).toBeTruthy();
  reply.resolve({ body: [item(3, "From the extension"), ...library] });
  await waitFor(() => expect(card("From the extension")).toBeTruthy());
  vi.restoreAllMocks();
});

test("switching accounts never shows the previous user's items", async () => {
  const view = await open();
  const reply = deferred();
  handlers["GET /bookmarks"] = () => reply.promise;
  auth.userId = "bob";
  view.rerender(<Home />);
  expect(card("React docs")).toBeNull();
  reply.resolve({ body: [item(9, "Bob's item")] });
  await waitFor(() => expect(card("Bob's item")).toBeTruthy());
});

test("the page settles instead of re-rendering forever", async () => {
  let renders = 0;
  render(<Profiler id="app" onRender={() => { renders++; }}><Home /></Profiler>);
  await waitFor(() => expect(card("React docs")).toBeTruthy());
  await new Promise(r => setTimeout(r, 400));
  const settled = renders;
  await new Promise(r => setTimeout(r, 400));
  expect(renders).toBe(settled);
});

// ── Search ───────────────────────────────────────────────────────────────────

test("the grid stays up while a search runs, and clearing it is instant", async () => {
  await open();
  const reply = deferred();
  handlers["GET /search"] = () => reply.promise;
  type("hooks");
  await waitFor(() => expect(count("GET /search")).toBe(1));
  expect(card("React docs")).toBeTruthy();
  expect(card("Postgres guide")).toBeTruthy();

  reply.resolve({ body: [library[0]] });
  await waitFor(() => expect(card("Postgres guide")).toBeNull());
  expect(card("React docs")).toBeTruthy();
  // The sidebar and chips still describe the whole vault, not just the results
  expect(screen.getAllByRole("button", { name: /^sql/ }).length).toBeGreaterThan(0);

  type("");
  expect(card("Postgres guide")).toBeTruthy();
  expect(count("GET /bookmarks")).toBe(1);
});

test("a slow older search can't replace the results of a newer one", async () => {
  await open();
  const slow = deferred();
  handlers["GET /search"] = url =>
    url.searchParams.get("q") === "old" ? slow.promise : { body: [item(5, "New result")] };
  type("old");
  await waitFor(() => expect(count("GET /search")).toBe(1));
  type("new & improved");
  await waitFor(() => expect(card("New result")).toBeTruthy());

  await act(async () => slow.resolve({ body: [item(4, "Old result")] }));
  expect(card("Old result")).toBeNull();
  expect(card("New result")).toBeTruthy();
});

// ── Changing items ───────────────────────────────────────────────────────────

async function deleteCard(title: string) {
  const root = card(title)!.closest(".group") as HTMLElement;
  await userEvent.click(within(root).getByRole("button", { name: "Delete item" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete" }));
}

test("deleting removes the card at once, without reloading the list", async () => {
  await open();
  const reply = deferred();
  handlers["DELETE /bookmarks/:id"] = () => reply.promise;
  await deleteCard("React docs");
  expect(card("React docs")).toBeNull();
  await act(async () => reply.resolve({ body: {} }));
  expect(count("GET /bookmarks")).toBe(1);
});

test("a delete the server refuses brings the card back and says why", async () => {
  await open();
  handlers["DELETE /bookmarks/:id"] = () => ({ status: 500, body: {} });
  await deleteCard("React docs");
  await waitFor(() => expect(card("React docs")).toBeTruthy());
  expect(screen.getByText(/couldn't delete that item/i)).toBeTruthy();
});

test("a saved link appears immediately and then finishes in place", async () => {
  await open();
  const saved = item(7, "New link", { status: "processing" });
  handlers["POST /bookmarks"] = () => ({ body: { data: saved } });
  handlers["GET /bookmarks/:id"] = () => ({ body: { ...saved, status: "completed", key_insight: "All done" } });
  await userEvent.click(screen.getByRole("button", { name: "Save a link" }));
  await userEvent.type(screen.getByLabelText("TITLE"), "New link");
  await userEvent.type(screen.getByLabelText("URL"), "example.com/7");
  await userEvent.click(screen.getByRole("button", { name: "Add link" }));
  expect(card("New link")).toBeTruthy();
  await waitFor(() => expect(screen.getByText(/All done/)).toBeTruthy(), { timeout: 3000 });
  expect(screen.getAllByRole("heading", { level: 3, name: "New link" })).toHaveLength(1);
});

// ── Chat ─────────────────────────────────────────────────────────────────────

test("a citation opens its item even when it isn't in the list", async () => {
  await open();
  const cited = item(99, "Archived paper", { is_archived: true });
  handlers["POST /chat"] = () => ({ body: { response: "It is in the paper [1].", sources: [cited] } });
  await userEvent.click(screen.getByRole("button", { name: "Ask" }));
  await userEvent.type(screen.getByPlaceholderText(/ask anything/i), "Where is it?{Enter}");
  await userEvent.click(await screen.findByRole("button", { name: "1" }));
  expect(panel("Archived paper")).toBeTruthy();
});

// ── Panels and screen sizes ──────────────────────────────────────────────────

test("Esc closes one layer at a time, and only leaves the field while typing", async () => {
  await open();
  await userEvent.click(card("React docs")!);
  const details = panel("React docs")!.closest(".fixed") as HTMLElement;

  await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
  await userEvent.keyboard("{Escape}");
  expect(panel("Edit item")).toBeNull();
  expect(panel("React docs")).toBeTruthy();

  await userEvent.click(searchBox());
  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).not.toBe(searchBox());
  expect(panel("React docs")).toBeTruthy();

  await userEvent.keyboard("{Escape}");
  expect(panel("React docs")).toBeNull();
});

test.each([
  ["a phone", 390, 844, true],
  ["a phone turned sideways", 844, 390, true],
  ["a tablet", 820, 1180, false],
  ["a laptop", 1366, 768, false],
])("%s gets the right navigation", async (_, width, height, hasDrawer) => {
  setScreen(width, height);
  await open();
  expect(screen.queryByRole("button", { name: "Open menu" }) !== null).toBe(hasDrawer);
  // The closed drawer must be out of reach, not just out of sight
  expect(screen.queryByRole("button", { name: "Save a link" }) === null).toBe(hasDrawer);
});

// ── Uploads ──────────────────────────────────────────────────────────────────

const pickFiles = (...files: File[]) =>
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files } });

test("uploads show their progress, then become cards", async () => {
  await open();
  pickFiles(new File(["a"], "one.pdf"), new File(["b"], "two.pdf"));
  const list = await screen.findByRole("list", { name: "Uploads" });
  await waitFor(() => expect(FakeUpload.all).toHaveLength(1));
  expect(within(list).getByText("Waiting")).toBeTruthy(); // two.pdf

  act(() => FakeUpload.all[0].progress(40));
  expect(within(list).getByText("Uploading 40%")).toBeTruthy();
  act(() => FakeUpload.all[0].progress(100));
  expect(within(list).getByText("Saving")).toBeTruthy();

  await act(async () => FakeUpload.all[0].finish(200, { data: item(10, "First document") }));
  expect(card("First document")).toBeTruthy();
  expect(within(list).queryByText("one.pdf")).toBeNull();

  await waitFor(() => expect(FakeUpload.all).toHaveLength(2));
  await act(async () => FakeUpload.all[1].finish(502, { detail: "Storage is down." }));
  expect(within(list).getByText("Storage is down.")).toBeTruthy();
  await userEvent.click(within(list).getByRole("button", { name: "Dismiss two.pdf" }));
  expect(screen.queryByRole("list", { name: "Uploads" })).toBeNull();
});

test("a file that can't be used is refused without being sent", async () => {
  await open();
  const huge = new File(["x"], "huge.pdf");
  Object.defineProperty(huge, "size", { value: 21 * 1024 * 1024 });
  pickFiles(new File(["x"], "photo.png"), huge);
  expect(await screen.findByText(/isn't supported/)).toBeTruthy();
  expect(screen.getByText(/over the 20 MB limit/)).toBeTruthy();
  expect(FakeUpload.all).toHaveLength(0);
});
