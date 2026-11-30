import json
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

import stt_worker  # noqa: E402


class DummyHead:
    def __init__(self, text: str) -> None:
        self.text = text


class TestSttWorker(unittest.TestCase):
    def test_extract_gigaam_text_prefers_e2e(self) -> None:
        raw = {"raw": DummyHead("привет мир"), "e2e": DummyHead("Привет, мир!")}
        self.assertEqual(stt_worker.extract_gigaam_text(raw), "Привет, мир!")
        self.assertEqual(stt_worker.extract_gigaam_text("hello"), "hello")
        self.assertEqual(stt_worker.extract_gigaam_text(DummyHead("ok")), "ok")

    def test_merge_adjacent_segments(self) -> None:
        segs = [
            {"speakerId": "SPEAKER_00", "startSec": 0.0, "endSec": 2.0, "text": "Привет."},
            {"speakerId": "SPEAKER_00", "startSec": 2.5, "endSec": 4.0, "text": "Как дела?"},
            {"speakerId": "SPEAKER_01", "startSec": 4.2, "endSec": 6.0, "text": "Отлично!"},
        ]
        merged = stt_worker.merge_adjacent_segments(segs, max_gap_sec=1.5)
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]["text"], "Привет. Как дела?")
        self.assertEqual(merged[0]["endSec"], 4.0)
        self.assertEqual(merged[1]["speakerId"], "SPEAKER_01")

    def test_dedupe_overlapping_turns_and_normalize_speakers(self) -> None:
        turns = [
            {"speaker": "SPEAKER_07", "start": 10.0, "end": 20.0},
            # Short parasitic echo starting slightly before SPEAKER_07
            {"speaker": "SPEAKER_11", "start": 9.9, "end": 11.2},
            # Short parasitic echo nested inside SPEAKER_07
            {"speaker": "SPEAKER_12", "start": 12.1, "end": 13.4},
            # Same-speaker overlap should merge
            {"speaker": "SPEAKER_07", "start": 19.5, "end": 22.0},
            # Real longer concurrent speech should be preserved
            {"speaker": "SPEAKER_04", "start": 16.0, "end": 25.0},
        ]
        deduped = stt_worker.dedupe_overlapping_turns(turns)
        self.assertEqual(len(deduped), 2)
        self.assertEqual(deduped[0]["speaker"], "SPEAKER_07")
        self.assertAlmostEqual(deduped[0]["end"], 22.0)
        self.assertEqual(deduped[1]["speaker"], "SPEAKER_04")

        normalized = stt_worker.normalize_speaker_labels(
            [
                {"speakerId": "SPEAKER_07", "startSec": 0.0, "endSec": 5.0, "text": "A"},
                {"speakerId": "SPEAKER_04", "startSec": 5.0, "endSec": 9.0, "text": "B"},
                {"speakerId": "SPEAKER_07", "startSec": 9.0, "endSec": 12.0, "text": "C"},
            ]
        )
        self.assertEqual(
            [s["speakerId"] for s in normalized],
            ["SPEAKER_00", "SPEAKER_01", "SPEAKER_00"],
        )

    def test_probe_and_doctor_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "tone.wav"
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(16000)
                wf.writeframes(b"\x00\x00" * 16000 * 2)  # 2 seconds of silence

            probe_res = subprocess.run(
                [sys.executable, str(ROOT / "python" / "stt_worker.py"), "probe", "--input", str(wav_path)],
                capture_output=True,
                text=True,
                check=True,
            )
            probe_data = json.loads(probe_res.stdout.strip().splitlines()[-1])
            self.assertEqual(probe_data["event"], "probe")
            self.assertAlmostEqual(probe_data["duration_sec"], 2.0, places=1)

            doc_res = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "python" / "stt_worker.py"),
                    "doctor",
                    "--models-dir",
                    tmp,
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            doc_data = json.loads(doc_res.stdout.strip().splitlines()[-1])
            self.assertEqual(doc_data["event"], "doctor")
            self.assertIn("recommendedDevice", doc_data["report"])
            self.assertFalse(doc_data["report"]["gigaamModelReady"])


if __name__ == "__main__":
    unittest.main()
