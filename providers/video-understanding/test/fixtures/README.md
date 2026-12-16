# Fixtures

Real responses, recorded on 2026-12-16.

| File | Source |
|---|---|
| `openrouter.models.json` | `GET https://openrouter.ai/api/v1/models` (no key), cut to every free model that takes video, one paid one and one free model that does not, and to the fields the picker reads |
| `gemini.bad-key.400.json` | `generateContent` on `gemini-4-hydrogen` with an invalid key |
| `gemini.unknown-field.400.json` | the same with a misspelled field. Google checks the request's shape before the key, which is how the request bodies here were checked without one |
| `openrouter.bad-key.401.json` | `POST /chat/completions` with an invalid key |
| `nvidia.bad-key.403.json` | `POST https://integrate.api.nvidia.com/v1/chat/completions` with an invalid key |

No successful answer is recorded: no key was available. `test/live.test.ts` covers that when one is set.
