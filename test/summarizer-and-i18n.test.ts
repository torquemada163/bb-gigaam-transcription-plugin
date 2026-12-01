import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveLocale, translate, translations } from "../src/i18n.ts";
import { buildSummaryPrompt, parseSummaryJson } from "../src/summarizer.ts";

describe("i18n bilingual dictionary", () => {
  it("keeps complete key parity between en and ru", () => {
    const enKeys = Object.keys(translations.en).sort();
    const ruKeys = Object.keys(translations.ru).sort();
    assert.deepEqual(ruKeys, enKeys);
  });

  it("resolves locale and interpolates placeholders", () => {
    assert.equal(resolveLocale("ru", "en-US"), "ru");
    assert.equal(resolveLocale("en", "ru-RU"), "en");
    assert.equal(resolveLocale("auto", "ru-RU"), "ru");
    assert.equal(resolveLocale("auto", "en-US"), "en");

    assert.equal(
      translate("ru", "speakersCount", { count: 3 }),
      "Спикеров: 3",
    );
    assert.equal(
      translate("en", "speakersCount", { count: 3 }),
      "3 speakers",
    );
  });
});

describe("summarizer prompt & parser", () => {
  it("parses fenced JSON with agreements and promises", () => {
    const raw = [
      "```json",
      JSON.stringify({
        summary: "Команда согласовала запуск плагина.",
        keyTopics: ["Архитектура", "Релиз"],
        commitments: [
          {
            kind: "promise",
            owner: "Иван",
            recipient: "Ольга",
            description: "Сделать тесты до пятницы",
            dueText: "Пятница",
            sourceStartSec: 42,
          },
          {
            kind: "agreement",
            owner: "Все",
            recipient: "",
            description: "Использовать sherpa-onnx по умолчанию",
            dueText: null,
            sourceStartSec: 95,
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseSummaryJson(raw);
    assert.equal(parsed.summaryMd, "Команда согласовала запуск плагина.");
    assert.deepEqual(parsed.keyTopics, ["Архитектура", "Релиз"]);
    assert.equal(parsed.commitments.length, 2);
    assert.equal(parsed.commitments[0].kind, "promise");
    assert.equal(parsed.commitments[0].sourceStartSec, 42);
  });

  it("falls back gracefully when model returns plain text", () => {
    const parsed = parseSummaryJson("Plain text summary without JSON.");
    assert.equal(parsed.summaryMd, "Plain text summary without JSON.");
    assert.deepEqual(parsed.commitments, []);
  });

  it("builds speaker-attributed prompt with language instruction", () => {
    const prompt = buildSummaryPrompt({
      title: "Architecture review",
      meetingDate: "2026-11-28",
      speakers: { SPEAKER_00: "Alex" },
      outputLanguage: "auto",
      detectedLanguage: "ru",
      segments: [
        {
          id: "seg_1",
          transcriptionId: "trn_1",
          seq: 0,
          speakerId: "SPEAKER_00",
          startSec: 12,
          endSec: 20,
          text: "Договорились созвониться в понедельник.",
          edited: false,
        },
      ],
    });
    assert.match(prompt, /Write ALL output fields .* in Russian/);
    assert.match(prompt, /Do NOT call tools/);
    assert.match(prompt, /\[12s \/ 00:12\] Alex:/);
    assert.match(prompt, /STRICTLY EXCLUDE from `commitments`/);
    assert.match(prompt, /Routine standup \/ daily status updates/);
  });
});
