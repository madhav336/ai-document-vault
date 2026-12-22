import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { API_BASE } from "./config";
import { Bookmark } from "./types";

const SEARCH_DELAY_MS = 300;
// Coming back to the tab refreshes the list, so items saved elsewhere (another
// tab, the browser extension) show up without a reload. At most this often.
const FOCUS_REFRESH_MS = 10_000;
// How long to keep polling an item stuck in "processing" before assuming the
// background job died (e.g. the host restarted mid-enrichment) and standing down.
const POLL_GIVE_UP_MS = 180_000;

const findIn = (list: Bookmark[] | null, id: number) => list?.find(b => b.id === id);

/**
 * The user's items: loading, searching, polling, and local edits.
 *
 * The library and the search results are kept apart, so searching never empties
 * the sidebar and clearing a search is instant. Whatever is on screen stays there
 * until its replacement has arrived.
 */
export function useVault() {
  const { getToken, isSignedIn } = useAuth();

  const [library, setLibrary] = useState<Bookmark[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showArchived, setShowArchivedState] = useState(false);

  const [searchQuery, setSearchQueryState] = useState("");
  // null until the current search has answered
  const [results, setResults] = useState<Bookmark[] | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);

  // The item open in the detail panel. Kept whole, because a cited or related
  // item isn't necessarily in the list on screen.
  const [opened, setOpened] = useState<Bookmark | null>(null);

  // A new request cancels the previous one, so a slow old answer can't land last.
  const loadRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const lastLoadedAt = useRef(0);

  const fetchItems = useCallback(async (path: string, signal: AbortSignal): Promise<Bookmark[]> => {
    const token = await getToken();
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    const data = await res.json();
    signal.throwIfAborted();
    if (!res.ok || !Array.isArray(data)) throw new Error(`Request failed (${res.status})`);
    return data;
  }, [getToken]);

  // --- Library ---
  const loadLibrary = useCallback(async ({ quiet = false } = {}) => {
    loadRequest.current?.abort();
    const request = new AbortController();
    loadRequest.current = request;
    if (!quiet) setIsLoading(true);
    try {
      const data = await fetchItems(`/bookmarks?archived=${showArchived}`, request.signal);
      lastLoadedAt.current = Date.now();
      // Items still being saved have a temporary negative id and aren't on the server yet.
      setLibrary(prev => [...prev.filter(b => b.id < 0), ...data]);
      setLoadFailed(false);
    } catch {
      if (!request.signal.aborted && !quiet) setLoadFailed(true);
    } finally {
      if (!request.signal.aborted) setIsLoading(false);
    }
  }, [fetchItems, showArchived]);

  useEffect(() => {
    if (isSignedIn) Promise.resolve().then(() => loadLibrary());
  }, [isSignedIn, loadLibrary]);

  useEffect(() => {
    const onFocus = () => {
      if (isSignedIn && lastLoadedAt.current && Date.now() - lastLoadedAt.current > FOCUS_REFRESH_MS) {
        loadLibrary({ quiet: true });
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isSignedIn, loadLibrary]);

  const setShowArchived = useCallback((next: boolean) => {
    if (next === showArchived) return;
    // The two lists share nothing, so don't leave one showing under the other's heading.
    setLibrary([]);
    setIsLoading(true);
    setShowArchivedState(next);
  }, [showArchived]);

  // --- Search ---
  const setSearchQuery = useCallback((next: string) => {
    searchRequest.current?.abort();
    setSearchQueryState(next);
    setSearchFailed(false);
    if (next.trim()) {
      setIsSearching(true);
    } else {
      setResults(null);
      setIsSearching(false);
    }
  }, []);

  const runSearch = useCallback(async () => {
    searchRequest.current?.abort();
    const request = new AbortController();
    searchRequest.current = request;
    setIsSearching(true);
    try {
      const data = await fetchItems(`/search?q=${encodeURIComponent(searchQuery.trim())}`, request.signal);
      setResults(data);
      setSearchFailed(false);
    } catch {
      if (request.signal.aborted) return;
      setResults([]);
      setSearchFailed(true);
    } finally {
      if (!request.signal.aborted) setIsSearching(false);
    }
  }, [fetchItems, searchQuery]);

  useEffect(() => {
    if (!searchQuery.trim()) return;
    const timer = setTimeout(runSearch, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchQuery, runSearch]);

  // --- Local edits, applied everywhere an item is held ---
  const patchItem = useCallback((id: number, patch: (item: Bookmark) => Bookmark) => {
    const apply = (list: Bookmark[]) => list.map(b => (b.id === id ? patch(b) : b));
    setLibrary(apply);
    setResults(prev => prev && apply(prev));
    setOpened(prev => (prev?.id === id ? patch(prev) : prev));
  }, []);

  const addItem = useCallback((item: Bookmark) => {
    const add = (list: Bookmark[]) => [item, ...list.filter(b => b.id !== item.id)];
    setLibrary(add);
    setResults(prev => prev && add(prev));
  }, []);

  const removeItem = useCallback((id: number) => {
    const remove = (list: Bookmark[]) => list.filter(b => b.id !== id);
    setLibrary(remove);
    setResults(prev => prev && remove(prev));
    setOpened(prev => (prev?.id === id ? null : prev));
  }, []);

  /** Swap a temporary item for the one the server saved. */
  const replaceItem = useCallback((temporaryId: number, item: Bookmark) => {
    // A refresh may have already brought the saved copy in, so drop that first.
    setLibrary(prev => prev.filter(b => b.id !== item.id));
    patchItem(temporaryId, () => item);
  }, [patchItem]);

  /** Reload everything on screen, e.g. to undo a change the server rejected. */
  const refresh = useCallback(() => {
    loadLibrary();
    if (searchQuery.trim()) runSearch();
  }, [loadLibrary, runSearch, searchQuery]);

  // --- Polling ---
  // Asks only about the items still being enriched and patches them in place.
  //
  // pollTick exists because `processingIds` alone cannot re-arm this effect: if
  // an item is *still* processing after a poll, the derived string is identical,
  // the dependency compares equal, and polling would stop after a single attempt
  // — leaving the card stuck on "analyzing" until a manual refresh.
  const [pollTick, setPollTick] = useState(0);
  const pollStartedAt = useRef<{ key: string; at: number } | null>(null);
  const processingIds = Array.from(new Set(
    [...library, ...(results ?? []), ...(opened ? [opened] : [])]
      .filter(b => b.status === "processing" && b.id > 0)
      .map(b => b.id)
  )).sort((a, b) => a - b).join(",");

  useEffect(() => {
    if (!processingIds) {
      pollStartedAt.current = null;
      return;
    }
    // Restart the clock whenever the set of in-flight items changes.
    if (pollStartedAt.current?.key !== processingIds) {
      pollStartedAt.current = { key: processingIds, at: Date.now() };
    }
    const elapsed = Date.now() - pollStartedAt.current.at;
    if (elapsed > POLL_GIVE_UP_MS) return;

    // Back off as the wait grows: quick feedback for a short scrape, easier on
    // the API for a long multi-page document.
    const delay = elapsed < 15_000 ? 1_500 : elapsed < 60_000 ? 3_000 : 6_000;
    const timer = setTimeout(async () => {
      const token = await getToken();
      await Promise.all(processingIds.split(",").map(async id => {
        try {
          const res = await fetch(`${API_BASE}/bookmarks/${id}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) return;
          const item: Bookmark = await res.json();
          patchItem(item.id, () => item);
        } catch {
          /* try again on the next tick */
        }
      }));
      setPollTick(tick => tick + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [processingIds, pollTick, getToken, patchItem]);

  return {
    library,
    /** What to show: search results once they arrive, otherwise the library. */
    items: results ?? library,
    hasResults: results !== null,
    openedItem: opened && (findIn(results, opened.id) ?? findIn(library, opened.id) ?? opened),
    openItem: setOpened,
    isLoading,
    isSearching,
    failed: searchQuery.trim() ? searchFailed : loadFailed,
    searchQuery,
    setSearchQuery,
    showArchived,
    setShowArchived,
    addItem,
    patchItem,
    removeItem,
    replaceItem,
    refresh,
  };
}
