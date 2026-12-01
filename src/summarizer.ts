import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { formatTimestamp, resolveSpeakerName } from "./db.ts";
import type { SttSettingsValues } from "./settings.ts";
import type { CommitmentKind, Segment } from "./types.ts";

const summaryResponseSchema = z.object({
  summary: z.string(),
  keyTopics: z.array(z.string()).default([]),
  commitments: z
    .array(
      z.object({
        kind: z.enum(["agreement", "promise", "action_item"]).default("agreement"),
        owner: z.string().default(""),
        recipient: z.string().default(""),
        description: z.string(),
        dueText: z.string().nullable().optional(),
        sourceStartSec: z.number().nonnegative().nullable().optional(),
      }),
    )
    .default([]),
});

export interface SummaryResult {
  summaryMd: string;
  keyTopics: string[];
  commitments: Array<{
    kind: CommitmentKind;
    owner: string;
    recipient: string;
    description: string;
    dueText: string | null;
    sourceStartSec: number | null;
  }>;
}

export function buildSummaryPrompt(input: {
  title: string;
  meetingDate: string;
  segments: Segment[];
  speakers: Record<string, string>;
  outputLanguage: "auto" | "ru" | "en";
  detectedLanguage?: string | null;
}): string {
  const targetLang =
    input.outputLanguage !== "auto"
      ? input.outputLanguage
      : input.detectedLanguage === "ru"
        ? "ru"
        : "en";

  const langInstruction =
    targetLang === "ru"
      ? "Write ALL output fields (summary, keyTopics, commitments) in Russian."
      : "Write ALL output fields (summary, keyTopics, commitments) in English.";

  // Build formatted transcript capped safely to ~80k chars for single-pass context
  const lines = input.segments.map((seg) => {
    const name = resolveSpeakerName(seg.speakerId, input.speakers);
    return `[${Math.floor(seg.startSec)}s / ${formatTimestamp(seg.startSec)}] ${name}: ${seg.text}`;
  });
  let transcript = lines.join("\n");
  if (transcript.length > 80_000) {
    transcript =
      transcript.slice(0, 60_000) +
      "\n...[middle truncated for length]...\n" +
      transcript.slice(-18_000);
  }

  return [
    "You are an expert meeting analyst. Analyze the following speaker-diarized transcript and return ONLY a valid JSON object (no markdown fences, no commentary before or after).",
    "IMPORTANT: This is a single-turn automated JSON extraction task. Do NOT call tools, inspect files, or follow workspace/AGENTS.md/MEMORY.md workflows. Keep internal reasoning brief and output ONLY the final valid JSON object directly.",
    langInstruction,
    "",
    "Strict requirements:",
    "1. `summary`: concise structured Markdown summary covering the meeting purpose, main discussion points (including participants' status updates and current work plans if this is a standup/daily sync), and conclusions.",
    "2. `keyTopics`: array of 3-8 short topic strings.",
    "3. `commitments`: follow STRICT precision over recall. Extract ONLY genuine commitments created or confirmed during this meeting — explicit mutual agreements, explicit promises made to another participant/team, or explicit new action items / assignments requested during the discussion. If none occurred, return an empty array `[]` — NEVER invent or inflate commitments.",
    "   INCLUDE ONLY:",
    '   - `agreement`: a mutual decision, agreed schedule/date, rule, or process confirmed by participants (e.g. "agreed to run the migration tomorrow at 14:00", "always coordinate VM restarts with Dmitry and post in the deploy channel").',
    '   - `promise`: a participant explicitly committing to another person or team (in response to a request/question or volunteering to deliver something for them).',
    '   - `action_item`: a concrete NEW task explicitly assigned to or requested from someone during the meeting.',
    "   STRICTLY EXCLUDE from `commitments` (put these in `summary` instead):",
    "   - Routine standup / daily status updates about a speaker's own ongoing work or sprint backlog (e.g. 'continuing task #1710', 'wrapping up last sprint tasks', 'working on automation today').",
    "   - Unilateral personal intentions, tentative ideas, hypotheticals, or thinking aloud without a commitment to anyone (e.g. 'if we have time we might test X', 'probably will write an email', 'we can adjust it later if needed').",
    "   - Already completed past work.",
    "   Each commitment must have:",
    '   - `kind`: "agreement" | "promise" | "action_item"',
    "   - `owner`: speaker name who made the promise / owns the action (or 'All' / 'Все' for mutual agreements)",
    "   - `recipient`: speaker name to whom it was promised or agreed with (empty string if general)",
    "   - `description`: clear, specific statement of what was agreed or promised",
    "   - `dueText`: deadline or condition if mentioned, else null",
    "   - `sourceStartSec`: integer start timestamp in seconds from the transcript bracket (e.g. 142) if identifiable, else null",
    "",
    "Output JSON schema:",
    '{"summary": "...", "keyTopics": ["..."], "commitments": [{"kind": "promise", "owner": "...", "recipient": "...", "description": "...", "dueText": null, "sourceStartSec": 120}]}',
    "",
    `Meeting title: ${input.title}`,
    `Meeting date: ${input.meetingDate}`,
    "",
    "Transcript:",
    transcript,
  ].join("\n");
}

export function parseSummaryJson(rawText: string): SummaryResult {
  const trimmed = rawText.trim();
  // Strip optional ```json ... ``` fences and locate outermost JSON object
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    // Graceful fallback: return raw text as summary if model replied in plain Markdown
    return {
      summaryMd: trimmed,
      keyTopics: [],
      commitments: [],
    };
  }

  const jsonSlice = candidate.slice(firstBrace, lastBrace + 1);
  const parsed = JSON.parse(jsonSlice);
  const validated = summaryResponseSchema.parse(parsed);
  return {
    summaryMd: validated.summary.trim(),
    keyTopics: validated.keyTopics.map((t) => t.trim()).filter(Boolean),
    commitments: validated.commitments
      .filter((c) => c.description.trim().length > 0)
      .map((c) => ({
        kind: c.kind,
        owner: c.owner.trim(),
        recipient: c.recipient.trim(),
        description: c.description.trim(),
        dueText: c.dueText?.trim() || null,
        sourceStartSec:
          typeof c.sourceStartSec === "number" && Number.isFinite(c.sourceStartSec)
            ? Math.max(0, c.sourceStartSec)
            : null,
      })),
  };
}

const SUMMARY_TIMEOUT_MS = 600_000; // 10 minutes — accommodates long meetings and reasoning models

async function summarizeViaOpenAiCompatible(
  prompt: string,
  settings: SttSettingsValues,
  signal: AbortSignal,
): Promise<string> {
  const baseUrl = settings.summaryApiBaseUrl.trim().replace(/\/+$/, "");
  const model = settings.summaryApiModel.trim();
  if (!baseUrl) {
    throw new Error(
      "OpenAI-compatible API Base URL is empty. Configure summaryApiBaseUrl in STT Center settings.",
    );
  }
  if (!model) {
    throw new Error(
      "OpenAI-compatible Model ID is empty. Configure summaryApiModel in STT Center settings.",
    );
  }

  const endpoint = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (settings.summaryApiKey?.trim()) {
    headers.authorization = `Bearer ${settings.summaryApiKey.trim()}`;
  }

  const combinedSignal =
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.any([signal, AbortSignal.timeout(SUMMARY_TIMEOUT_MS)])
      : signal;

  const response = await fetch(endpoint, {
    method: "POST",
    signal: combinedSignal,
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "You analyze meeting transcripts and output strict JSON with summary, keyTopics, and commitments.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Summary API returned HTTP ${response.status}: ${errText.slice(0, 400)}`,
    );
  }

  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = body.choices?.[0]?.message?.content;
  if (!content || typeof content !== "string") {
    throw new Error("Summary API returned an empty response");
  }
  return content;
}

async function summarizeViaBbHiddenThread(
  bb: BbPluginApi,
  prompt: string,
  settings: SttSettingsValues,
  signal: AbortSignal,
): Promise<string> {
  // Resolve a project (prefer personal project or first available project)
  const projects = await bb.sdk.projects.list({ includePersonal: true });
  const targetProject =
    projects.find((p) => (p as { kind?: string }).kind === "personal") ??
    projects[0];

  if (!targetProject) {
    throw new Error(
      "No BB project available to run hidden summary thread. Create a project or switch summary mode to OpenAI-compatible API.",
    );
  }

  const spawned = await bb.sdk.threads.spawn({
    projectId: targetProject.id,
    environment: { type: "project-default" },
    prompt,
    title: "STT Center: meeting summary",
    visibility: "hidden",
    ...(settings.summaryBbProvider.trim()
      ? { providerId: settings.summaryBbProvider.trim() }
      : {}),
    ...(settings.summaryBbModel.trim()
      ? { model: settings.summaryBbModel.trim() }
      : {}),
  });
  const threadId = spawned.id;

  const onAbort = () => {
    void bb.sdk.threads.stop({ threadId }).catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    try {
      await bb.sdk.threads.wait({
        threadId,
        status: "idle",
        timeoutMs: SUMMARY_TIMEOUT_MS,
        signal,
      } as Parameters<typeof bb.sdk.threads.wait>[0]);
    } catch (waitErr) {
      const msg = waitErr instanceof Error ? waitErr.message : String(waitErr);
      if (/timed out/i.test(msg)) {
        const providerHint = settings.summaryBbProvider.trim()
          ? `provider "${settings.summaryBbProvider.trim()}"`
          : "the default BB provider";
        throw new Error(
          `Timed out after ${Math.round(SUMMARY_TIMEOUT_MS / 60_000)} minutes waiting for summary thread ${threadId} (${providerHint}). Try selecting a faster BB provider or non-reasoning model in Settings → Plugins → STT Center.`,
        );
      }
      throw waitErr;
    }

    const out = await bb.sdk.threads.output({ threadId });
    const text =
      typeof out === "string"
        ? out
        : (out as { text?: string; output?: string })?.text ??
          (out as { output?: string })?.output ??
          "";
    if (!text.trim()) {
      throw new Error("Hidden BB summary thread returned empty output");
    }
    return text;
  } finally {
    signal.removeEventListener("abort", onAbort);
    await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
    await bb.sdk.threads.archive({ threadId }).catch(() => undefined);
  }
}

export async function generateMeetingSummary(
  bb: BbPluginApi,
  settings: SttSettingsValues,
  input: {
    title: string;
    meetingDate: string;
    segments: Segment[];
    speakers: Record<string, string>;
    detectedLanguage?: string | null;
  },
  signal: AbortSignal,
): Promise<SummaryResult> {
  if (settings.summaryProviderMode === "disabled") {
    return { summaryMd: "", keyTopics: [], commitments: [] };
  }
  if (input.segments.length === 0) {
    return { summaryMd: "", keyTopics: [], commitments: [] };
  }

  const prompt = buildSummaryPrompt({
    title: input.title,
    meetingDate: input.meetingDate,
    segments: input.segments,
    speakers: input.speakers,
    outputLanguage: settings.summaryLanguage,
    detectedLanguage: input.detectedLanguage,
  });

  const rawText =
    settings.summaryProviderMode === "openai-compatible"
      ? await summarizeViaOpenAiCompatible(prompt, settings, signal)
      : await summarizeViaBbHiddenThread(bb, prompt, settings, signal);

  return parseSummaryJson(rawText);
}
