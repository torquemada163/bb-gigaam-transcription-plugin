import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_STT_PUBLIC_SETTINGS,
  SttSettingsStore,
  type KvLike,
} from "../src/settings.ts";

class MemoryKv implements KvLike {
  readonly data = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
}

test("SttSettingsStore persists public settings in KV and secrets in 0600 file only", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "stt-settings-test-"));
  try {
    const kv = new MemoryKv();
    const store = new SttSettingsStore(kv, tmpDir);

    const initial = await store.get();
    assert.deepEqual(
      {
        uiLanguage: initial.uiLanguage,
        storageDir: initial.storageDir,
        device: initial.device,
        gigaamRevision: initial.gigaamRevision,
        diarizationEngine: initial.diarizationEngine,
        summaryProviderMode: initial.summaryProviderMode,
      },
      {
        uiLanguage: DEFAULT_STT_PUBLIC_SETTINGS.uiLanguage,
        storageDir: "",
        device: "auto",
        gigaamRevision: "rnnt",
        diarizationEngine: "sherpa-onnx",
        summaryProviderMode: "bb-provider",
      },
    );
    assert.equal(initial.hfToken, undefined);
    assert.equal(initial.summaryApiKey, undefined);

    const updated = await store.update({
      uiLanguage: "ru",
      storageDir: "/tmp/my-meetings",
      device: "mps",
      summaryLanguage: "ru",
      hfToken: "hf_secret_test_value",
      summaryApiKey: "sk-secret-test-value",
    });

    assert.equal(updated.uiLanguage, "ru");
    assert.equal(updated.storageDir, "/tmp/my-meetings");
    assert.equal(updated.device, "mps");
    assert.equal(updated.summaryLanguage, "ru");
    assert.equal(updated.hfToken, "hf_secret_test_value");
    assert.equal(updated.summaryApiKey, "sk-secret-test-value");

    // Secrets must NEVER appear inside KV storage
    const serializedKv = JSON.stringify([...kv.data.entries()]);
    assert.equal(serializedKv.includes("hf_secret_test_value"), false);
    assert.equal(serializedKv.includes("sk-secret-test-value"), false);

    // Public view excludes secrets
    const pub = await store.getPublic();
    assert.equal("hfToken" in pub, false);
    assert.equal("summaryApiKey" in pub, false);

    // Secret status reports booleans only
    const secretStatus = await store.getSecretStatus();
    assert.deepEqual(secretStatus, {
      hasHfToken: true,
      hasSummaryApiKey: true,
    });

    // Verify 0600 file permissions on POSIX
    if (process.platform !== "win32") {
      const secretsPath = path.join(tmpDir, "secrets", "stt-secrets.json");
      const mode = statSync(secretsPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Clearing a secret with null removes it
    await store.update({ hfToken: null, summaryApiKey: "" });
    const afterClear = await store.get();
    assert.equal(afterClear.hfToken, undefined);
    assert.equal(afterClear.summaryApiKey, undefined);
    assert.deepEqual(await store.getSecretStatus(), {
      hasHfToken: false,
      hasSummaryApiKey: false,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SttSettingsStore validates URL fields and rejects invalid URLs", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "stt-settings-url-"));
  try {
    const store = new SttSettingsStore(new MemoryKv(), tmpDir);

    await assert.rejects(
      () => store.update({ summaryApiBaseUrl: "not-a-url" }),
      /http\(s\) URL/i,
    );

    const ok = await store.update({
      summaryApiBaseUrl: "http://127.0.0.1:11434/v1",
      hfEndpoint: "https://hf-mirror.com",
    });
    assert.equal(ok.summaryApiBaseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(ok.hfEndpoint, "https://hf-mirror.com");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
