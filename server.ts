import "dotenv/config";
import express, { type Request, type Response } from "express";
import fs from "fs";
import http from "http";
import multer from "multer";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createPartFromUri, GoogleGenAI, Type } from "@google/genai";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import JSZip from "jszip";
import WordExtractor from "word-extractor";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type TemplateId = "general" | "standup" | "sales" | "one" | "board";

const TEMPLATE_GUIDANCE: Record<TemplateId, { label: string; instructions: string }> = {
  general: {
    label: "General",
    instructions:
      "This is a general meeting. Summarize key discussion points, extract confirmed decisions, list action items with explicit owners and deadlines, and surface open questions.",
  },
  standup: {
    label: "Standup",
    instructions:
      "This is a daily standup. Summarize completed progress and today's plans concisely. Treat any blockers, missing access, or dependencies as open questions.",
  },
  sales: {
    label: "Sales call",
    instructions:
      "This is a sales call. Capture customer needs, pain points, budget/pricing discussions, objections, timeline, and concrete next steps. Put unapproved budgets or unclear sign-off authority into open questions.",
  },
  one: {
    label: "1:1",
    instructions:
      "This is a 1:1 meeting. Capture constructive feedback, career or sprint goals, workload/wellbeing observations, and mutual follow-ups per person.",
  },
  board: {
    label: "Board minutes",
    instructions:
      "These are formal board minutes. Capture formal resolutions, approved plans/budgets, audit or governance reports, deferred/tabled votes as open questions, and exact responsible officers or directors.",
  },
};

const ALLOWED_TEXT_MODELS = new Set(["gemini-4-hydrogen", "gemini-3.1-flash-lite"]);

const uploadDir = path.join(os.tmpdir(), "karyasync-uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({
  dest: uploadDir,
  limits: {
    fileSize: 250 * 1024 * 1024, // Up to 250 MB video/audio recordings
  },
});

function inferMediaMimeType(originalName: string, providedMime: string): string {
  const clean = (providedMime || "").split(";")[0].trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") {
    return clean;
  }
  const ext = path.extname(originalName || "").toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".m4v": "video/mp4",
    ".3gp": "video/3gpp",
    ".3gpp": "video/3gpp",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".pdf": "application/pdf",
  };
  return map[ext] || "video/mp4";
}

type DocumentKind = "pdf" | "docx" | "doc" | "pptx" | "ppt" | "spreadsheet" | "text" | null;

function inferDocumentKind(originalName: string, providedMime: string): DocumentKind {
  const ext = path.extname(originalName || "").toLowerCase();
  const mime = (providedMime || "").split(";")[0].trim().toLowerCase();

  if (ext === ".pdf" || mime === "application/pdf") return "pdf";
  if (
    ext === ".docx" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (ext === ".doc" || mime === "application/msword") return "doc";
  if (
    ext === ".pptx" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (ext === ".ppt" || mime === "application/vnd.ms-powerpoint") return "ppt";
  if (
    ext === ".xlsx" ||
    ext === ".xls" ||
    ext === ".csv" ||
    mime.includes("spreadsheetml") ||
    mime === "application/vnd.ms-excel" ||
    mime === "text/csv"
  ) {
    return "spreadsheet";
  }
  if (
    ext === ".txt" ||
    ext === ".md" ||
    ext === ".vtt" ||
    ext === ".srt" ||
    ext === ".rtf" ||
    mime.startsWith("text/")
  ) {
    return "text";
  }
  return null;
}

function decodeXmlEntities(xmlText: string): string {
  return xmlText
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

async function extractTextFromZipXmlSlides(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return na - nb;
    });

  const sections: string[] = [];
  for (const slidePath of slideFiles) {
    const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || "?";
    const xml = await zip.files[slidePath].async("string");
    const paragraphs = xml.split(/<\/a:p>/i);
    const lines: string[] = [];
    for (const p of paragraphs) {
      const runs = Array.from(p.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)).map((m) =>
        decodeXmlEntities(m[1])
      );
      const joined = runs.join("").replace(/\s+/g, " ").trim();
      if (joined) lines.push(joined);
    }

    const notePath = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    let notesText = "";
    if (zip.files[notePath]) {
      const noteXml = await zip.files[notePath].async("string");
      const noteRuns = Array.from(noteXml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)).map((m) =>
        decodeXmlEntities(m[1])
      );
      notesText = noteRuns.join(" ").replace(/\s+/g, " ").trim();
    }

    if (lines.length || notesText) {
      sections.push(
        `Slide ${slideNum}: ${lines.join(" · ")}${notesText ? ` (Notes: ${notesText})` : ""}`
      );
    }
  }
  return sections.join("\n").trim();
}

async function extractTextFromDocumentFile(
  localPath: string,
  originalName: string,
  kind: Exclude<DocumentKind, "pdf" | null>
): Promise<string> {
  if (kind === "docx") {
    const result = await mammoth.extractRawText({ path: localPath });
    const txt = (result.value || "").replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
    if (txt) return txt;
    // Fallback XML extraction
    const buf = await fs.promises.readFile(localPath);
    const zip = await JSZip.loadAsync(buf);
    const docXml = await zip.files["word/document.xml"]?.async("string");
    if (docXml) {
      const runs = Array.from(docXml.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/gi)).map((m) =>
        decodeXmlEntities(m[1])
      );
      return runs.join(" ").replace(/\s+/g, " ").trim();
    }
    return "";
  }

  if (kind === "doc") {
    try {
      const extractor = new WordExtractor();
      const doc = await extractor.extract(localPath);
      const combined = [doc.getHeaders(), doc.getBody(), doc.getFootnotes(), doc.getEndnotes()]
        .filter(Boolean)
        .join("\n")
        .replace(/\r\n/g, "\n")
        .replace(/\n{2,}/g, "\n")
        .trim();
      if (combined) return combined;
    } catch {
      // Fallback if .doc is actually OOXML, RTF, HTML, or plain text
    }
    try {
      const res = await mammoth.extractRawText({ path: localPath });
      if (res.value?.trim()) return res.value.trim();
    } catch {
      // Ignore and try plain/HTML text fallback
    }
    const raw = await fs.promises.readFile(localPath, "utf8");
    return raw
      .replace(/<[^>]+>/g, " ")
      .replace(/\{\\[^{}]*\}/g, " ")
      .replace(/\\[a-z]+\d*\s?/gi, " ")
      .replace(/[^\x20-\x7E\n\r\t\u00A0-\uFFFF]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  if (kind === "pptx" || kind === "ppt") {
    const buf = await fs.promises.readFile(localPath);
    try {
      const slideText = await extractTextFromZipXmlSlides(buf);
      if (slideText) return slideText;
    } catch {
      // If legacy binary .ppt, try word-extractor / readable strings fallback
    }
    if (kind === "ppt") {
      try {
        const extractor = new WordExtractor();
        const doc = await extractor.extract(localPath);
        const body = doc.getBody()?.trim();
        if (body) return body;
      } catch {
        // Ignore
      }
      throw new Error(
        `Could not read legacy binary PowerPoint "${originalName}". Please save or export it as .pptx or .pdf and attach again.`
      );
    }
    return "";
  }

  if (kind === "spreadsheet") {
    const xlsxLib = (XLSX as unknown as { default?: typeof XLSX }).default ?? XLSX;
    const buf = await fs.promises.readFile(localPath);
    const wb = xlsxLib.read(buf, { type: "buffer", cellDates: true });
    const lines: string[] = [];
    for (const sheetName of wb.SheetNames) {
      const sheet = wb.Sheets[sheetName];
      if (!sheet) continue;
      const rows = xlsxLib.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        defval: "",
        blankrows: false,
      });
      rows.forEach((row, idx) => {
        const cells = (Array.isArray(row) ? row : [])
          .map((c) => String(c ?? "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        if (cells.length) {
          lines.push(`[${sheetName} · Row ${idx + 1}] ${cells.join(" | ")}`);
        }
      });
    }
    return lines.join("\n").trim();
  }

  // Plain text / Markdown / VTT / SRT / RTF
  const rawText = await fs.promises.readFile(localPath, "utf8");
  const ext = path.extname(originalName || "").toLowerCase();
  if (ext === ".vtt" || ext === ".srt") {
    return rawText
      .replace(/^WEBVTT.*$|^\d+\s*$|^.*-->.*$/gm, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }
  if (ext === ".rtf") {
    return rawText
      .replace(/\{\\[^{}]*\}/g, " ")
      .replace(/\\[a-z]+\d*\s?/gi, " ")
      .replace(/[{}]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return rawText.replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured. Please add your Gemini API key in the Settings > Secrets panel."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function extractReadableErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error?.message) return String(parsed.error.message);
    if (parsed?.message) return String(parsed.message);
  } catch {
    // Not raw JSON
  }
  return raw;
}

function isTransientHighDemand(err: unknown): boolean {
  const msg = extractReadableErrorMessage(err);
  return /503|UNAVAILABLE|high demand|overloaded|try again later/i.test(msg);
}

function isQuotaExceeded(err: unknown): boolean {
  const msg = extractReadableErrorMessage(err);
  return /RESOURCE_EXHAUSTED|Quota exceeded|rate.?limit|429/i.test(msg);
}

async function generateContentWithRetry(
  ai: GoogleGenAI,
  params: Parameters<GoogleGenAI["models"]["generateContent"]>[0]
) {
  const delays = [1000, 2200];
  let lastErr: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastErr = err;
      if (isQuotaExceeded(err) || !isTransientHighDemand(err) || attempt === delays.length) {
        break;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }

  // Fallback to gemini-3.1-flash-lite if primary model hits 503 high demand or 429 quota limit
  if (
    (isTransientHighDemand(lastErr) || isQuotaExceeded(lastErr)) &&
    params.model !== "gemini-3.1-flash-lite"
  ) {
    try {
      return await ai.models.generateContent({
        ...params,
        model: "gemini-3.1-flash-lite",
      });
    } catch (fallbackErr) {
      lastErr = fallbackErr;
    }
  }

  throw lastErr;
}

// Note: Avoid returning 403, 502, 503, or 504 from Express JSON routes because
// the nginx reverse proxy intercepts those status codes and replaces the JSON body
// with an HTML warmup/forbidden page (HTTP 200).
function formatGeminiError(err: unknown): { status: number; message: string } {
  const msg = extractReadableErrorMessage(err);
  if (/API_KEY_INVALID|PERMISSION_DENIED|401|403/i.test(msg)) {
    return {
      status: 401,
      message:
        "Gemini API key was rejected or missing. Please verify GEMINI_API_KEY in Settings > Secrets.",
    };
  }
  if (/RESOURCE_EXHAUSTED|Quota exceeded|rate.?limit|429/i.test(msg)) {
    return {
      status: 429,
      message:
        "Gemini API quota limit reached. Please wait a moment and try again, or check your billing quota in Settings > Secrets.",
    };
  }
  if (/503|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
    return {
      status: 429,
      message: `Gemini model is temporarily busy (${msg}). Please try again in a moment.`,
    };
  }
  if (/NOT_FOUND|404/i.test(msg)) {
    return {
      status: 404,
      message: `Requested Gemini model was not found or unavailable: ${msg}`,
    };
  }
  return { status: 500, message: msg || "Unexpected error calling Gemini API." };
}

function parseModelJson<T = Record<string, unknown>>(rawInput: string | undefined): T {
  const cleaned = (rawInput ?? "")
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!cleaned) {
    throw new Error("Gemini returned an empty response.");
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new Error("Gemini returned a malformed JSON payload. Please retry.");
  }
}

const MINUTES_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: "Concise meeting title derived from the notes or call.",
    },
    summary: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "2 to 4 concise executive summary bullet points tailored to the meeting type.",
    },
    decisions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING, description: "Confirmed decision statement." },
          source: {
            type: Type.STRING,
            description: "Exact verbatim line from the notes supporting this decision.",
          },
        },
        required: ["text", "source"],
      },
    },
    actions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          task: { type: Type.STRING, description: "Actionable task description." },
          owner: {
            type: Type.STRING,
            description: 'Person responsible, or "Not specified" if missing.',
          },
          deadline: {
            type: Type.STRING,
            description: 'Due date or timeframe, or "Not specified" if missing.',
          },
          source: {
            type: Type.STRING,
            description: "Exact verbatim line from the notes supporting this action.",
          },
        },
        required: ["task", "owner", "deadline", "source"],
      },
    },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING, description: "Open question, blocker, tentative idea, or unresolved topic." },
          source: {
            type: Type.STRING,
            description: "Exact verbatim line from the notes supporting this item.",
          },
        },
        required: ["text", "source"],
      },
    },
  },
  required: ["title", "summary", "decisions", "actions", "questions"],
};

async function generateMinutesWithGemini(
  notes: string,
  template: TemplateId,
  modelName?: string,
  callTitleHint?: string
) {
  const ai = getGeminiClient();
  const tpl = TEMPLATE_GUIDANCE[template] || TEMPLATE_GUIDANCE.general;
  const model =
    modelName && ALLOWED_TEXT_MODELS.has(modelName)
      ? modelName
      : "gemini-4-hydrogen";

  const systemInstruction = [
    "Act as a meticulous technical meeting secretary.",
    tpl.instructions,
    "Use ONLY facts present in the provided notes/transcript; never invent names, dates, figures, or decisions.",
    'For every decision, action, and open question, set "source" to the exact verbatim sentence or line from the notes it came from.',
    "Only confirmed decisions go in decisions; tentative ideas, deferred items, blockers, or unconfirmed proposals go in questions.",
    'If an action owner or deadline is missing, write "Not specified".',
    callTitleHint
      ? `If the transcript has no explicit title line, use "${callTitleHint}" as the basis for the title.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  const response = await generateContentWithRetry(ai, {
    model,
    contents: notes,
    config: {
      systemInstruction,
      responseMimeType: "application/json",
      responseSchema: MINUTES_SCHEMA,
    },
  });

  const parsed = parseModelJson<{
    title?: string;
    summary?: string[];
    decisions?: unknown[];
    actions?: unknown[];
    questions?: unknown[];
  }>(response.text);
  return {
    title:
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : callTitleHint || `${tpl.label} minutes`,
    summary: Array.isArray(parsed.summary) ? parsed.summary : [],
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
    actions: Array.isArray(parsed.actions) ? parsed.actions : [],
    questions: Array.isArray(parsed.questions) ? parsed.questions : [],
  };
}

async function waitForGeminiFileActive(ai: GoogleGenAI, fileName: string) {
  const maxAttempts = 80;
  for (let i = 0; i < maxAttempts; i++) {
    const fileInfo = await ai.files.get({ name: fileName });
    if (fileInfo.state === "ACTIVE") {
      return fileInfo;
    }
    if (fileInfo.state === "FAILED") {
      throw new Error(
        fileInfo.error?.message || "Gemini failed to process the uploaded video file."
      );
    }
    const delayMs = i < 5 ? 600 : 1200;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error("Timed out waiting for Gemini to process the uploaded video.");
}

const VIDEO_DOCUMENTATION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    transcriptLines: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Clean line-by-line transcript of spoken dialogue (e.g., 'Present: Name 1, Name 2.', 'Riya: I will send the slides by Friday.') and key visible on-screen text/actions.",
    },
    minutes: MINUTES_SCHEMA,
  },
  required: ["transcriptLines", "minutes"],
};

async function extractDocumentationFromMediaPart(
  ai: GoogleGenAI,
  mediaPart: Record<string, unknown>,
  options: {
    template: TemplateId;
    platformLabel: string;
    model: string;
    titleHint: string;
    sourceLabel?: string;
    recordedParticipants?: string;
  }
) {
  const tpl = TEMPLATE_GUIDANCE[options.template] || TEMPLATE_GUIDANCE.general;
  const prompt = [
    `Analyze this ${options.platformLabel} (${tpl.label}) video/audio and produce complete meeting documentation in a single JSON response.`,
    options.sourceLabel ? `Recorded source: "${options.sourceLabel}".` : "",
    options.recordedParticipants
      ? `Participants/people recorded: "${options.recordedParticipants}".`
      : "",
    "1) In transcriptLines: transcribe all spoken dialogue accurately line by line with speaker labels (identify names if spoken or visible on screen, otherwise Speaker 1, Speaker 2). If names are known, start with 'Present: Name 1, Name 2.'. Also capture decisive visual outcomes, shared slides, or on-screen text if relevant.",
    `2) In minutes: ${tpl.instructions}`,
    "Use ONLY facts present in the video/audio; never invent names, dates, or decisions.",
    'For every decision, action, and open question, set "source" to the exact verbatim line from transcriptLines it came from.',
    'If an action owner or deadline is missing, write "Not specified".',
    options.titleHint ? `Use "${options.titleHint}" as the basis for minutes.title if no explicit title is spoken.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const response = await generateContentWithRetry(ai, {
    model: options.model,
    contents: {
      parts: [mediaPart as never, { text: prompt }],
    },
    config: {
      responseMimeType: "application/json",
      responseSchema: VIDEO_DOCUMENTATION_SCHEMA,
    },
  });

  const parsed = parseModelJson<{
    transcriptLines?: unknown[];
    minutes?: {
      title?: string;
      summary?: unknown[];
      decisions?: unknown[];
      actions?: unknown[];
      questions?: unknown[];
    };
  }>(response.text);
  const min = parsed.minutes || {};
  const lines: string[] = Array.isArray(parsed.transcriptLines)
    ? parsed.transcriptLines.map((l: unknown) => String(l || "").trim()).filter(Boolean)
    : [];
  const summaryArr: string[] = Array.isArray(min.summary)
    ? min.summary.map((s: unknown) => String(s || "").trim()).filter(Boolean)
    : [];
  const transcript =
    lines.join("\n").trim() ||
    summaryArr.map((s) => `Visual summary: ${s}`).join("\n").trim();

  return {
    transcript,
    minutes: {
      title:
        typeof min.title === "string" && min.title.trim()
          ? min.title.trim()
          : options.titleHint || `${tpl.label} minutes`,
      summary: summaryArr,
      decisions: Array.isArray(min.decisions) ? min.decisions : [],
      actions: Array.isArray(min.actions) ? min.actions : [],
      questions: Array.isArray(min.questions) ? min.questions : [],
    },
  };
}

async function startServer() {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader("Permissions-Policy", "display-capture=(self), microphone=(self)");
    next();
  });
  app.use(express.json({ limit: "50mb" }));

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true, hasKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  app.post("/api/gemini/minutes", async (req: Request, res: Response) => {
    try {
      const { notes, template = "general", model } = req.body ?? {};
      if (typeof notes !== "string" || !notes.trim()) {
        res.status(400).json({ error: "Meeting notes are required." });
        return;
      }
      const tplId = (template in TEMPLATE_GUIDANCE ? template : "general") as TemplateId;
      const minutes = await generateMinutesWithGemini(notes.trim(), tplId, model);
      res.json({ minutes });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/gemini/ask", async (req: Request, res: Response) => {
    try {
      const { notes, question, template = "general", model } = req.body ?? {};
      if (typeof notes !== "string" || !notes.trim()) {
        res.status(400).json({ error: "Meeting notes are required to answer questions." });
        return;
      }
      if (typeof question !== "string" || !question.trim()) {
        res.status(400).json({ error: "A question is required." });
        return;
      }
      const ai = getGeminiClient();
      const tpl =
        TEMPLATE_GUIDANCE[(template in TEMPLATE_GUIDANCE ? template : "general") as TemplateId];
      const selectedModel =
        typeof model === "string" && ALLOWED_TEXT_MODELS.has(model)
          ? model
          : "gemini-4-hydrogen";

      const response = await generateContentWithRetry(ai, {
        model: selectedModel,
        contents: `Meeting notes:\n${notes}\n\nQuestion:\n${question}`,
        config: {
          systemInstruction: `You are KaryaSync's meeting assistant for a ${tpl.label} meeting. Answer the user's question strictly using the provided meeting notes. Do not invent owners, deadlines, or decisions. If the answer is not in the notes, say so clearly and concisely.`,
        },
      });

      res.json({ answer: (response.text ?? "").trim() || "No response returned." });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  const uploadSingleMedia = (fieldName: string) => {
    const mw = upload.single(fieldName);
    return (req: Request, res: Response, next: express.NextFunction) => {
      mw(req, res, (err: unknown) => {
        if (err) {
          const msg = err instanceof Error ? err.message : "File upload error.";
          res.status(400).json({ error: msg });
          return;
        }
        next();
      });
    };
  };

  async function extractDocumentationFromDocumentText(
    ai: GoogleGenAI,
    rawDocText: string,
    options: {
      template: TemplateId;
      docTypeLabel: string;
      model: string;
      titleHint: string;
    }
  ) {
    const tpl = TEMPLATE_GUIDANCE[options.template] || TEMPLATE_GUIDANCE.general;
    const clippedText = rawDocText.slice(0, 120_000);
    const prompt = [
      `Analyze this attached ${options.docTypeLabel} document (${tpl.label}) and produce complete structured documentation in a single JSON response.`,
      "1) In transcriptLines: break the document's factual content into clean, concise line-by-line source statements (preserving page/slide/sheet prefixes when present, one point per line) so each decision, action, or open question can cite an exact line.",
      `2) In minutes: ${tpl.instructions}`,
      "Use ONLY facts present in the document; never invent names, dates, figures, or decisions.",
      'For every decision, action, and open question, set "source" to the exact verbatim line from transcriptLines it came from.',
      'If an action owner or deadline is missing, write "Not specified".',
      options.titleHint ? `Use "${options.titleHint}" as the basis for minutes.title if no explicit title is present.` : "",
      "\nDocument content:\n",
      clippedText,
    ]
      .filter(Boolean)
      .join(" ");

    const response = await generateContentWithRetry(ai, {
      model: options.model,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: VIDEO_DOCUMENTATION_SCHEMA,
      },
    });

    const parsed = parseModelJson<{
      transcriptLines?: unknown[];
      minutes?: {
        title?: string;
        summary?: unknown[];
        decisions?: unknown[];
        actions?: unknown[];
        questions?: unknown[];
      };
    }>(response.text);
    const min = parsed.minutes || {};
    const lines: string[] = Array.isArray(parsed.transcriptLines)
      ? parsed.transcriptLines.map((l: unknown) => String(l || "").trim()).filter(Boolean)
      : [];
    const summaryArr: string[] = Array.isArray(min.summary)
      ? min.summary.map((s: unknown) => String(s || "").trim()).filter(Boolean)
      : [];
    const transcript =
      lines.join("\n").trim() ||
      clippedText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 120)
        .join("\n");

    return {
      transcript,
      minutes: {
        title:
          typeof min.title === "string" && min.title.trim()
            ? min.title.trim()
            : options.titleHint || `${tpl.label} summary`,
        summary: summaryArr,
        decisions: Array.isArray(min.decisions) ? min.decisions : [],
        actions: Array.isArray(min.actions) ? min.actions : [],
        questions: Array.isArray(min.questions) ? min.questions : [],
      },
    };
  }

  async function processLocalMediaFile(
    localPath: string,
    originalName: string,
    providedMime: string,
    body: Record<string, unknown>
  ) {
    let geminiFileName: string | undefined;
    try {
      const template = String(body?.template || "general");
      const platform = String(body?.platform || "zoom");
      const callTitle = String(body?.callTitle || "").trim();
      const meetingLink = String(body?.meetingLink || "").trim();
      const recordedParticipants = String(body?.recordedParticipants || "").trim();
      const sourceLabel = String(body?.sourceLabel || "").trim();
      const model = String(body?.model || "gemini-4-hydrogen");

      const tplId = (template in TEMPLATE_GUIDANCE ? template : "general") as TemplateId;
      const tpl = TEMPLATE_GUIDANCE[tplId];
      const selectedModel = ALLOWED_TEXT_MODELS.has(model)
        ? model
        : "gemini-4-hydrogen";

      const baseName = path.parse(originalName || "").name;
      const docKind = inferDocumentKind(originalName, providedMime);
      const ai = getGeminiClient();

      // Handle Office/Text/Spreadsheet documents (.doc, .docx, .pptx, .xlsx, .xls, .csv, .txt)
      if (docKind && docKind !== "pdf") {
        const extractedText = await extractTextFromDocumentFile(localPath, originalName, docKind);
        if (!extractedText) {
          return {
            status: 422,
            payload: {
              error: `No readable text was found in "${originalName}".`,
            },
          };
        }
        const docTypeLabel =
          docKind === "docx" || docKind === "doc"
            ? "Word document"
            : docKind === "pptx" || docKind === "ppt"
            ? "PowerPoint presentation"
            : docKind === "spreadsheet"
            ? "Excel / spreadsheet"
            : "text document";

        const titleHint =
          callTitle ||
          (baseName ? baseName.replace(/[_-]+/g, " ") : `${docTypeLabel} — ${tpl.label}`);

        const result = await extractDocumentationFromDocumentText(ai, extractedText, {
          template: tplId,
          docTypeLabel,
          model: selectedModel,
          titleHint,
        });

        return {
          status: 200,
          payload: {
            transcript: result.transcript,
            minutes: result.minutes,
            meetingLink,
            fileName: originalName,
          },
        };
      }

      const mimeType =
        docKind === "pdf"
          ? "application/pdf"
          : inferMediaMimeType(originalName, providedMime);

      const uploaded = await ai.files.upload({
        file: localPath,
        config: { mimeType },
      });
      geminiFileName = uploaded.name;

      const activeFile = uploaded.name
        ? await waitForGeminiFileActive(ai, uploaded.name)
        : uploaded;

      if (!activeFile.uri || !activeFile.mimeType) {
        throw new Error("Uploaded file did not return a valid Gemini URI.");
      }

      const platformLabel =
        docKind === "pdf"
          ? "PDF document"
          : platform === "zoom"
          ? "Zoom meeting"
          : platform === "meet"
          ? "Google Meet call"
          : platform === "website"
          ? "Website / browser tab session"
          : "Recorded video / meeting";

      const titleHint =
        callTitle ||
        (baseName && !/^recording/i.test(baseName)
          ? baseName.replace(/[_-]+/g, " ")
          : `${platformLabel} — ${tpl.label}`);

      const result = await extractDocumentationFromMediaPart(
        ai,
        createPartFromUri(activeFile.uri, activeFile.mimeType) as unknown as Record<string, unknown>,
        {
          template: tplId,
          platformLabel,
          model: selectedModel,
          titleHint,
          sourceLabel,
          recordedParticipants,
        }
      );

      if (!result.transcript) {
        return {
          status: 422,
          payload: {
            error:
              "No speech or readable content could be extracted from the attached file.",
          },
        };
      }

      return {
        status: 200,
        payload: {
          transcript: result.transcript,
          minutes: result.minutes,
          meetingLink,
          fileName: originalName,
        },
      };
    } finally {
      if (geminiFileName) {
        try {
          const ai = getGeminiClient();
          await ai.files.delete({ name: geminiFileName });
        } catch {
          // Ignore cleanup failure
        }
      }
    }
  }

  // Upload a Zoom / Google Meet / WhatsApp video or audio file via multipart/form-data
  app.post(
    "/api/gemini/process-video",
    uploadSingleMedia("media"),
    async (req: Request, res: Response) => {
      const localPath = req.file?.path;
      try {
        if (!req.file || !localPath) {
          res.status(400).json({ error: "Please attach a Zoom, Meet, or WhatsApp video/audio file." });
          return;
        }
        const out = await processLocalMediaFile(
          localPath,
          req.file.originalname,
          req.file.mimetype,
          (req.body ?? {}) as Record<string, unknown>
        );
        res.status(out.status).json(out.payload);
      } catch (err) {
        const { status, message } = formatGeminiError(err);
        res.status(status).json({ error: message });
      } finally {
        if (localPath && fs.existsSync(localPath)) {
          fs.unlink(localPath, () => undefined);
        }
      }
    }
  );

  // Chunked upload endpoints for larger videos (>20 MB) to stay safely under reverse-proxy body limits
  app.post(
    "/api/gemini/upload-chunk",
    uploadSingleMedia("chunk"),
    (req: Request, res: Response) => {
      const chunkPath = req.file?.path;
      try {
        const uploadId = String(req.body?.uploadId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const chunkIndex = Number(req.body?.chunkIndex);
        if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0 || !chunkPath) {
          res.status(400).json({ error: "Invalid video upload chunk." });
          return;
        }
        const chunkDir = path.join(uploadDir, `chunks-${uploadId}`);
        fs.mkdirSync(chunkDir, { recursive: true });
        fs.renameSync(chunkPath, path.join(chunkDir, `${String(chunkIndex).padStart(6, "0")}.part`));
        res.json({ ok: true });
      } catch (err) {
        if (chunkPath && fs.existsSync(chunkPath)) {
          fs.unlink(chunkPath, () => undefined);
        }
        res.status(500).json({
          error: err instanceof Error ? err.message : "Could not save video chunk.",
        });
      }
    }
  );

  app.post("/api/gemini/process-video-chunks", async (req: Request, res: Response) => {
    const uploadId = String(req.body?.uploadId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const totalChunks = Number(req.body?.totalChunks);
    const fileName = String(req.body?.fileName || "video.mp4");
    const mimeType = String(req.body?.mimeType || "video/mp4");
    const chunkDir = path.join(uploadDir, `chunks-${uploadId}`);
    const assembledPath = path.join(uploadDir, `assembled-${uploadId}-${Date.now()}`);

    try {
      if (!uploadId || !Number.isInteger(totalChunks) || totalChunks <= 0 || !fs.existsSync(chunkDir)) {
        res.status(400).json({ error: "Missing uploaded video chunks." });
        return;
      }

      const fh = await fs.promises.open(assembledPath, "w");
      try {
        for (let i = 0; i < totalChunks; i++) {
          const partPath = path.join(chunkDir, `${String(i).padStart(6, "0")}.part`);
          if (!fs.existsSync(partPath)) {
            throw new Error(`Missing chunk ${i + 1} of ${totalChunks}.`);
          }
          const chunkBuf = await fs.promises.readFile(partPath);
          await fh.write(chunkBuf);
        }
      } finally {
        await fh.close();
      }

      const out = await processLocalMediaFile(
        assembledPath,
        fileName,
        mimeType,
        (req.body ?? {}) as Record<string, unknown>
      );
      res.status(out.status).json(out.payload);
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    } finally {
      if (fs.existsSync(assembledPath)) {
        fs.unlink(assembledPath, () => undefined);
      }
      if (uploadId && fs.existsSync(chunkDir)) {
        fs.rm(chunkDir, { recursive: true, force: true }, () => undefined);
      }
    }
  });

  // Process a YouTube or direct video URL (e.g., yesterday's Zoom call link)
  app.post("/api/gemini/process-video-url", async (req: Request, res: Response) => {
    let tempFilePath: string | undefined;
    let geminiFileName: string | undefined;

    try {
      const {
        videoUrl,
        template = "general",
        platform = "zoom",
        callTitle = "",
        model = "gemini-4-hydrogen",
      } = req.body ?? {};

      if (typeof videoUrl !== "string" || !videoUrl.trim()) {
        res.status(400).json({ error: "A valid video URL is required." });
        return;
      }

      const rawUrl = videoUrl.trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        res.status(400).json({ error: "Invalid video URL format." });
        return;
      }

      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        res.status(400).json({ error: "Only HTTP/HTTPS video URLs are supported." });
        return;
      }

      const tplId = (template in TEMPLATE_GUIDANCE ? template : "general") as TemplateId;
      const tpl = TEMPLATE_GUIDANCE[tplId];
      const selectedModel = ALLOWED_TEXT_MODELS.has(model)
        ? model
        : "gemini-4-hydrogen";
      const platformLabel =
        platform === "zoom"
          ? "Zoom meeting"
          : platform === "meet"
          ? "Google Meet call"
          : "Recorded meeting";

      const ai = getGeminiClient();

      // Normalize YouTube links (youtu.be, youtube.com/watch, shorts, embed, live)
      let ytId = "";
      const host = parsedUrl.hostname.replace(/^www\./, "").toLowerCase();
      if (host === "youtu.be") {
        ytId = parsedUrl.pathname.replace(/^\//, "").split("/")[0] || "";
      } else if (host === "youtube.com" || host === "m.youtube.com") {
        if (parsedUrl.pathname === "/watch") {
          ytId = parsedUrl.searchParams.get("v") || "";
        } else {
          const m = parsedUrl.pathname.match(/^\/(?:shorts|embed|live)\/([^/?]+)/);
          if (m) ytId = m[1];
        }
      }

      let videoPart;
      if (ytId) {
        const canonicalYoutubeUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(ytId)}`;
        videoPart = { fileData: { fileUri: canonicalYoutubeUrl } };
      } else {
        const dlRes = await fetch(rawUrl);
        if (!dlRes.ok) {
          throw new Error(`Could not fetch video URL (HTTP ${dlRes.status}).`);
        }
        const contentType = dlRes.headers.get("content-type") || "video/mp4";
        const buf = Buffer.from(await dlRes.arrayBuffer());
        tempFilePath = path.join(uploadDir, `url-${Date.now()}.mp4`);
        fs.writeFileSync(tempFilePath, buf);

        const mimeType = inferMediaMimeType(parsedUrl.pathname, contentType);
        const uploaded = await ai.files.upload({
          file: tempFilePath,
          config: { mimeType },
        });
        geminiFileName = uploaded.name;
        const activeFile = uploaded.name
          ? await waitForGeminiFileActive(ai, uploaded.name)
          : uploaded;

        if (!activeFile.uri || !activeFile.mimeType) {
          throw new Error("Uploaded video URL did not return a valid Gemini URI.");
        }
        videoPart = createPartFromUri(activeFile.uri, activeFile.mimeType);
      }

      const titleHint =
        typeof callTitle === "string" && callTitle.trim()
          ? callTitle.trim()
          : `${platformLabel} — ${tpl.label}`;

      const result = await extractDocumentationFromMediaPart(
        ai,
        videoPart as unknown as Record<string, unknown>,
        {
          template: tplId,
          platformLabel,
          model: selectedModel,
          titleHint,
        }
      );

      if (!result.transcript) {
        res.status(422).json({
          error:
            "No speech or meeting dialogue could be extracted from the attached video URL.",
        });
        return;
      }

      res.json({
        transcript: result.transcript,
        minutes: result.minutes,
        videoUrl: rawUrl,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    } finally {
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        fs.unlink(tempFilePath, () => undefined);
      }
      if (geminiFileName) {
        try {
          const ai = getGeminiClient();
          await ai.files.delete({ name: geminiFileName });
        } catch {
          // Ignore cleanup failure
        }
      }
    }
  });

  // Live browser-recorded Zoom / Meet audio stream endpoint
  app.post("/api/gemini/record-summarize", async (req: Request, res: Response) => {
    try {
      const {
        audioBase64,
        mimeType = "audio/webm",
        template = "general",
        platform = "meet",
        callTitle = "",
        recordedParticipants = "",
        sourceLabel = "",
        model,
      } = req.body ?? {};

      if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
        res.status(400).json({ error: "Recorded audio data is required." });
        return;
      }

      const tplId = (template in TEMPLATE_GUIDANCE ? template : "general") as TemplateId;
      const tpl = TEMPLATE_GUIDANCE[tplId];
      const platformLabel =
        platform === "zoom"
          ? "Zoom call"
          : platform === "meet"
          ? "Google Meet call"
          : platform === "website"
          ? "Website / browser tab session"
          : "Recorded meeting";

      const ai = getGeminiClient();

      const cleanMime = String(mimeType).split(";")[0].trim() || "audio/webm";
      const transcribePrompt = [
        `Transcribe this ${platformLabel} (${tpl.label}) accurately.`,
        sourceLabel ? `Recorded source/tab: "${sourceLabel}".` : "",
        recordedParticipants
          ? `Participants/people being recorded: "${recordedParticipants}".`
          : "",
        "Format the transcript as clean line-by-line dialogue with speaker labels on their own lines (for example: 'Speaker 1: ...' or the speaker's actual name if introduced in the call).",
        "Keep one complete sentence or speaker turn per line so each line can be referenced individually.",
        "If participant names are mentioned, include a first line like 'Present: Name 1, Name 2.' if clearly audible.",
        "Return only the clean transcript text without markdown fences or commentary.",
      ]
        .filter(Boolean)
        .join(" ");

      const transcribeResponse = await generateContentWithRetry(ai, {
        model: "gemini-3.5-transcribe",
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: cleanMime,
                data: audioBase64,
              },
            },
            { text: transcribePrompt },
          ],
        },
      });

      const transcript = (transcribeResponse.text ?? "").trim();
      if (!transcript) {
        res.status(422).json({
          error:
            "No speech was detected in the recording. Make sure tab audio or microphone input was active during the call.",
        });
        return;
      }

      const titleHint =
        typeof callTitle === "string" && callTitle.trim()
          ? callTitle.trim()
          : `${platformLabel} — ${tpl.label}`;

      const minutes = await generateMinutesWithGemini(
        transcript,
        tplId,
        model,
        titleHint
      );

      res.json({ transcript, minutes });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 300_000;
  httpServer.headersTimeout = 60_000;

  if (process.env.NODE_ENV !== "production") {
    const { createServer } = await import("vite");
    const vite = await createServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*all", (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, "index.html");
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build output not found. Run npm run build first.");
      }
    });
  }

  const port = Number(process.env.PORT) || 3000;
  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`KaryaSync server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
