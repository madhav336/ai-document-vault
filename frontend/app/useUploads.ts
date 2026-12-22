import { useCallback, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { API_BASE } from "./config";
import { Bookmark } from "./types";

// Same limits as the backend, checked here so a bad file is refused immediately
// rather than after it has been sent.
const MAX_UPLOAD_MB = 20;
const EXTENSIONS = [".pdf", ".txt", ".md", ".markdown", ".docx"];

export type Upload = {
  id: number;
  name: string;
  /** 0–100, or null while waiting its turn */
  progress: number | null;
  error?: string;
};

let nextId = 1;

function problemWith(file: File): string | undefined {
  if (!EXTENSIONS.some(ext => file.name.toLowerCase().endsWith(ext))) {
    return "This file type isn't supported. Use PDF, Word (.docx), Markdown or text.";
  }
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return `This file is over the ${MAX_UPLOAD_MB} MB limit.`;
  if (file.size === 0) return "This file is empty.";
}

/** fetch() can't report upload progress, so this one request uses XMLHttpRequest. */
function send(file: File, token: string | null, onProgress: (percent: number) => void): Promise<Bookmark> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/documents/upload`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let body: { data?: Bookmark; detail?: unknown } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON: handled as a failure below */
      }
      if (xhr.status === 200 && body.data) return resolve(body.data);
      if (xhr.status === 429) return reject(new Error("Too many uploads at once. Try this one again in a minute."));
      reject(new Error(typeof body.detail === "string" ? body.detail : "The upload failed. Please try again."));
    };
    xhr.onerror = () => reject(new Error("The connection was lost. Please try again."));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}

/** Uploads files one at a time and tracks each one until it is saved or fails. */
export function useUploads(onUploaded: (item: Bookmark) => void) {
  const { getToken } = useAuth();
  const [uploads, setUploads] = useState<Upload[]>([]);

  const dismissUpload = useCallback((id: number) => {
    setUploads(prev => prev.filter(u => u.id !== id));
  }, []);

  const uploadFiles = useCallback(async (files: File[]) => {
    const batch = files.map(file => ({ id: nextId++, file, error: problemWith(file) }));
    setUploads(prev => [
      ...prev,
      ...batch.map(({ id, file, error }) => ({ id, name: file.name, progress: null, error })),
    ]);

    for (const { id, file, error } of batch) {
      if (error) continue;
      const update = (change: Partial<Upload>) =>
        setUploads(prev => prev.map(u => (u.id === id ? { ...u, ...change } : u)));
      update({ progress: 0 });
      try {
        // Session tokens last a minute, so each file gets a fresh one.
        const item = await send(file, await getToken(), progress => update({ progress }));
        onUploaded(item);
        dismissUpload(id);
      } catch (err) {
        update({ error: err instanceof Error ? err.message : "The upload failed. Please try again." });
      }
    }
  }, [getToken, onUploaded, dismissUpload]);

  return { uploads, uploadFiles, dismissUpload };
}
