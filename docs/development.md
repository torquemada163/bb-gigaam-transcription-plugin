# Development

## Local setup

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
python3 -m unittest discover -s test -p "test_*.py"
npm run build
```

## Live testing in bb

```sh
bb plugin install . --yes
bb plugin reload stt-center
bb stt doctor
```

## Verification checks

```sh
npm run typecheck
npm test
npm run build
npm run check:install
npm run check:package
```

## Architecture

- `server.ts` — BB plugin backend factory (SQLite migrations, settings, RPC handlers, Range HTTP audio streaming, background job worker, storage watcher, `bb stt` CLI).
- `app.tsx` + `components/stt/` — Bilingual React frontend (`navPanel` + `settingsSection` slots, dialogs, audio player, detail view, settings UI, environment doctor).
- `src/` — Shared Zod schemas (`types.ts`, `contract.ts`), i18n dictionary (`i18n.ts`), SQLite repository (`db.ts`), media storage (`storage.ts`), folder auto-indexer (`storage-sync.ts`), settings store (`settings.ts`), Python runner (`python-runner.ts`), and LLM summarizer (`summarizer.ts`).
- `python/stt_worker.py` — Standalone cross-platform ML worker (doctor, probe, download, transcribe with diarization).
