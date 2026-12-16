# cross-check fixtures

Real output of two unrelated speech models on the same audio, recorded 2026-12-16. Text only: the audio is not stored.

| File | Audio | `whisper` | `sensevoice` |
|---|---|---|---|
| `zh-noisy-clip.json` | 14 s of Mandarin speech, heavily compressed | vid2context.com, `stt/cloudflare-binding/@cf/openai/whisper-large-v3-turbo` (start times to the second, as the page shows them; each end is the next start) | SenseVoice small (int8, 2024-07-17) run locally with sherpa-onnx, language `zh` |
| `clean-speech.json` | The five sample recordings (`test_wavs/`, 4 to 7 s each) published with the SenseVoice model in `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` on Hugging Face: clear speech in English, Japanese, Korean, Mandarin (`zh`) and Cantonese (`yue`) | Whisper large-v3-turbo run locally with faster-whisper (int8, beam 1) | the same SenseVoice, language detected |

Whisper's own score did not show the problem: the same model run locally with faster-whisper garbled the
same lines with `avg_logprob` -0.22 to -0.24, and gave the clean, correct English sample -0.23 and the clean Mandarin one -0.25.
