# Tests

Most tests live next to the code they check. This folder holds the cross-service
checks.

## Where the tests are

| What | Where | Covers |
| --- | --- | --- |
| AI backend | `web/ai-backend/tests/` | Answers, frame timing, safety rules, history, alerts, SOS, live voice, OCR, distance |
| Multimedia | `multimedia/tests/` | Frame selection, blur, OCR, database, retention, search (`RUN_MYSQL_TESTS=1`, `RUN_LIVE_TESTS=1` for the heavier ones) |
| Phone app | `mobile/native/tests/` | Logic tests (`npm test`) and screen tests (`npm run test:ui`) |
| Voice service | `mobile/voice-service/tests/` | Run inside Docker with fake models |
| OCR worker | `tests/test_ocr_worker.py` | Languages, confidence, bad image, busy and loading cases |

## Scripts in this folder

| File | What it does |
| --- | --- |
| `ocr_benchmark.py` | Measures OCR accuracy and speed on the synthetic images in `fixtures/ocr/` and prints JSON |
| `live_voice_browser.py` | Opens Chrome, makes a real caregiver call with a fake microphone and measures that audio arrives |
| `stack_persistence.py` | Starts a fresh Docker stack, restarts it and checks the data survives (opt-in) |

`test_integration.py`, `test_mobile.py`, `test_multimedia.py` and `test_web_ai.py`
are still **empty placeholders**. Do not report them as real tests.

## Run them

From the repository root. Keep test output out of the repository.

```powershell
.\multimedia\api\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider
```

The commands for every other suite are in the [main README](../README.md#run-the-tests),
and the benchmark and browser-call commands are in
[docs/SETUP.md](../docs/SETUP.md#tests-and-review).

Test only with people who agreed to it, and keep personal recordings out of Git.
