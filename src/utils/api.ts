import type { MeetingMinutes } from "../types";

export const ALL_SUPPORTED_ACCEPT =
  ".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.csv,.txt,.md,.vtt,.srt,.rtf,video/*,.mp4,.webm,.mov,.mkv,.avi,.3gp,.3gpp,.m4v,.mpeg,.mpg,audio/*,.mp3,.wav,.m4a,.ogg,.opus,.aac,.flac";

export const MEDIA_EXT_RE =
  /\.(mp4|mov|webm|mkv|avi|3gp|3gpp|m4v|mpeg|mpg|m4a|mp3|wav|ogg|opus|aac|flac)$/i;

export const DOCUMENT_EXT_RE =
  /\.(pdf|doc|docx|ppt|pptx|xls|xlsx|csv|txt|md|vtt|srt|rtf)$/i;

export function isDocumentFile(file: File): boolean {
  if (DOCUMENT_EXT_RE.test(file.name)) return true;
  const t = (file.type || "").toLowerCase();
  return (
    t === "application/pdf" ||
    t.includes("wordprocessingml") ||
    t.includes("msword") ||
    t.includes("presentationml") ||
    t.includes("ms-powerpoint") ||
    t.includes("spreadsheetml") ||
    t.includes("ms-excel") ||
    t.startsWith("text/")
  );
}

export async function parseApiResponse<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();

  if (!trimmed) {
    throw new Error(
      res.ok
        ? "Server returned an empty response. Please try again."
        : `Request failed (HTTP ${res.status}).`
    );
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (res.status === 413 || /413 Request Entity Too Large/i.test(trimmed)) {
      throw new Error(
        "The attached file exceeds the proxy size limit. Please try again or use a smaller file."
      );
    }
    if (/Starting Server|warmup/i.test(trimmed)) {
      throw new Error(
        "Server was restarting or temporarily busy. Please try attaching your file again."
      );
    }
    if (/<!doctype|<html/i.test(trimmed)) {
      throw new Error(
        `Server returned an HTML error page (HTTP ${res.status}). Please retry in a moment.`
      );
    }
    throw new Error(
      res.ok
        ? `Server returned non-JSON data: ${trimmed.slice(0, 120)}`
        : `Request failed (HTTP ${res.status}): ${trimmed.slice(0, 120)}`
    );
  }
}

export interface ProcessVideoPayload {
  transcript?: string;
  minutes?: MeetingMinutes;
  meetingLink?: string;
  fileName?: string;
  error?: string;
}

const DIRECT_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024; // Keep safely under 32 MB proxy limit
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;

export async function uploadMediaAndProcess(
  file: Blob,
  fileName: string,
  meta: {
    template: string;
    platform: string;
    meetingLink?: string;
    callTitle?: string;
    recordedParticipants?: string;
    sourceLabel?: string;
    model?: string;
  },
  onProgress?: (msg: string) => void
): Promise<ProcessVideoPayload> {
  if (file.size <= DIRECT_UPLOAD_LIMIT_BYTES) {
    const formData = new FormData();
    formData.append(
      "media",
      file instanceof File
        ? file
        : new File([file], fileName, { type: file.type || "application/octet-stream" })
    );
    formData.append("template", meta.template);
    formData.append("platform", meta.platform);
    if (meta.meetingLink) formData.append("meetingLink", meta.meetingLink);
    if (meta.callTitle) formData.append("callTitle", meta.callTitle);
    if (meta.recordedParticipants) formData.append("recordedParticipants", meta.recordedParticipants);
    if (meta.sourceLabel) formData.append("sourceLabel", meta.sourceLabel);
    if (meta.model) formData.append("model", meta.model);

    const res = await fetch("/api/gemini/process-video", {
      method: "POST",
      body: formData,
    });
    const data = await parseApiResponse<ProcessVideoPayload>(res);
    if (!res.ok || !data.minutes) {
      throw new Error(data.error || `Processing failed (HTTP ${res.status}).`);
    }
    return data;
  }

  // Chunked upload for large files (> 20 MB)
  const uploadId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE_BYTES);

  for (let i = 0; i < totalChunks; i++) {
    onProgress?.(`Uploading "${fileName}" (${i + 1}/${totalChunks})...`);
    const start = i * CHUNK_SIZE_BYTES;
    const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
    const chunkBlob = file.slice(start, end);

    const chunkForm = new FormData();
    chunkForm.append("uploadId", uploadId);
    chunkForm.append("chunkIndex", String(i));
    chunkForm.append("chunk", chunkBlob, `${fileName}.part`);

    const chunkRes = await fetch("/api/gemini/upload-chunk", {
      method: "POST",
      body: chunkForm,
    });
    const chunkData = await parseApiResponse<{ ok?: boolean; error?: string }>(chunkRes);
    if (!chunkRes.ok || !chunkData.ok) {
      throw new Error(chunkData.error || `Chunk upload failed (HTTP ${chunkRes.status}).`);
    }
  }

  onProgress?.(`Gemini AI is analyzing "${fileName}"...`);
  const finalizeRes = await fetch("/api/gemini/process-video-chunks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      uploadId,
      totalChunks,
      fileName,
      mimeType: file.type || "application/octet-stream",
      template: meta.template,
      platform: meta.platform,
      meetingLink: meta.meetingLink || "",
      callTitle: meta.callTitle || "",
      recordedParticipants: meta.recordedParticipants || "",
      sourceLabel: meta.sourceLabel || "",
      model: meta.model || "gemini-4-hydrogen",
    }),
  });
  const data = await parseApiResponse<ProcessVideoPayload>(finalizeRes);
  if (!finalizeRes.ok || !data.minutes) {
    throw new Error(data.error || `Processing failed (HTTP ${finalizeRes.status}).`);
  }
  return data;
}
