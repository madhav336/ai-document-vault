import { useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { API_BASE } from "./config";
import { ChatMessage, ChatSource } from "./types";

const HISTORY_LIMIT = 20;

/** One line of the /chat stream. */
type ChatEvent =
  | { type: "sources"; sources: ChatSource[] }
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error" };

async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? ""; // the last line may still be arriving
      for (const line of lines) if (line) yield JSON.parse(line);
    }
  } finally {
    reader.cancel().catch(() => {}); // already closed, or no longer needed
  }
}

function loadMessages(key: string | null): ChatMessage[] {
  if (!key || typeof window === "undefined") return [];
  try {
    const saved: ChatMessage[] = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    return saved.map(m =>
      m.isWriting ? { ...m, isWriting: false, error: "The page was reloaded before this answer finished." } : m
    );
  } catch {
    return [];
  }
}

/** What the model is told was said before: only questions that got an answer. */
function toHistory(messages: ChatMessage[]) {
  return messages
    .filter((m, i) => {
      const answer = m.role === "user" ? messages[i + 1] : m;
      return answer?.content && !answer.error;
    })
    .slice(-HISTORY_LIMIT)
    .map(({ role, content }) => ({ role, content }));
}

/**
 * The conversation. Messages always come in pairs: a question, then its answer,
 * which is there from the start (`isWriting`) and fills in as it arrives.
 *
 * Kept in sessionStorage, so it survives a refresh but not closing the tab.
 */
export function useChat() {
  const { getToken, userId } = useAuth();
  const storageKey = userId ? `vault_chat_${userId}` : null;
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages(storageKey));
  const request = useRef<AbortController | null>(null);
  const isAnswering = messages.at(-1)?.isWriting ?? false;

  useEffect(() => {
    if (!storageKey) return;
    try {
      if (messages.length) sessionStorage.setItem(storageKey, JSON.stringify(messages));
      else sessionStorage.removeItem(storageKey);
    } catch {
      // Storage is full or blocked: the chat still works, it just won't be kept
    }
  }, [messages, storageKey]);

  useEffect(() => () => request.current?.abort(), []);

  async function ask(question: string, earlier: ChatMessage[]) {
    const controller = new AbortController();
    request.current = controller;
    let answer: ChatMessage = { role: "model", content: "", isWriting: true };
    const update = (changes: Partial<ChatMessage>) => {
      if (request.current !== controller) return; // the conversation has moved on
      answer = { ...answer, ...changes };
      setMessages([...earlier, { role: "user", content: question }, answer]);
    };
    update({});

    let error: string | undefined = "The answer didn't come through.";
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body: JSON.stringify({ message: question, history: toHistory(earlier), stream: true }),
        signal: controller.signal,
      });
      if (res.status === 429) error = "That's a lot of questions at once. Wait a minute, then try again.";
      if (res.ok && res.body) {
        for await (const event of readEvents(res.body)) {
          if (event.type === "sources") update({ sources: event.sources });
          if (event.type === "text") update({ content: answer.content + event.text });
          // Finished as soon as the server says so, however long the connection
          // takes to close
          if (event.type === "done") {
            error = undefined;
            break;
          }
        }
      }
    } catch {
      // Falls through with the error still set
    }
    if (error && controller.signal.aborted) error = "You stopped this answer.";
    else if (error && answer.content) error = "The answer was cut off.";
    update({ isWriting: false, error });
  }

  return {
    messages,
    isAnswering,
    send: (question: string) => {
      if (!isAnswering) ask(question, messages);
    },
    /** Asks the last question again, replacing its answer. */
    retry: () => {
      const question = messages.at(-2);
      if (question && !isAnswering) ask(question.content, messages.slice(0, -2));
    },
    /** Ends the answer early, keeping what has been written. */
    stop: () => request.current?.abort(),
    clear: () => {
      const running = request.current;
      request.current = null;
      running?.abort();
      setMessages([]);
    },
  };
}
