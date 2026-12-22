import React from "react";
import { Upload } from "../app/useUploads";

interface UploadListProps {
  uploads: Upload[];
  onDismiss: (id: number) => void;
}

function statusText({ progress, error }: Upload) {
  if (error) return error;
  if (progress === null) return "Waiting";
  return progress < 100 ? `Uploading ${progress}%` : "Saving";
}

/** Files on their way to the server. Each row leaves once its card is in the grid. */
export default function UploadList({ uploads, onDismiss }: UploadListProps) {
  if (uploads.length === 0) return null;

  return (
    <ul
      aria-label="Uploads"
      className="mb-4 flex max-h-60 shrink-0 list-none flex-col gap-2 overflow-y-auto rounded-xl border border-(--border) bg-(--surface) p-3"
    >
      {uploads.map(upload => (
        <li key={upload.id} className="text-[13px]">
          <div className="flex items-center gap-3">
            <span className="min-w-0 flex-1 truncate font-medium text-(--text)">{upload.name}</span>
            {!upload.error && <span className="shrink-0 text-xs text-(--text-muted)">{statusText(upload)}</span>}
            {upload.error && (
              <button
                type="button"
                onClick={() => onDismiss(upload.id)}
                aria-label={`Dismiss ${upload.name}`}
                className="focus-ring shrink-0 cursor-pointer rounded-md px-1.5 text-(--text-muted) outline-none hover:text-(--text)"
              >
                ×
              </button>
            )}
          </div>
          {upload.error ? (
            <p role="alert" className="mt-0.5 text-xs text-(--danger)">{upload.error}</p>
          ) : (
            <div
              role="progressbar"
              aria-label={upload.name}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={upload.progress ?? 0}
              className="mt-1.5 h-1 overflow-hidden rounded-full bg-(--surface-hover)"
            >
              <div
                className="h-full rounded-full bg-(--accent) transition-[width] duration-200"
                style={{ width: `${upload.progress ?? 0}%` }}
              />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
