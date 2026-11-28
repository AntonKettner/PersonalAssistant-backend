# Issues — Personal Assistant app rework

Source: user voice notes of 2026-11-28 after first look at the installed OpenWhispr PA build. Each issue is one file with front matter (`id`, `status`, `priority`, `repo`). Status flow: `draft` -> `specced` (council-reviewed technical spec) -> `in-progress` -> `done` (verified in the staging build).

| ID | Category | Title | Priority |
| --- | --- | --- | --- |
| STT-1 | Speech-to-text | [Dictation + Meetings STT settings with one shared provider key](01-speech-to-text/STT-1-shared-provider-keys.md) | P0 |
| STT-2 | Speech-to-text | [Soniox fine-grained settings everywhere](01-speech-to-text/STT-2-soniox-fine-settings.md) | P0 |
| STT-3 | Speech-to-text | [Soniox for audio upload (async)](01-speech-to-text/STT-3-soniox-upload.md) | P0 |
| MTG-1 | Meetings | [Note recording becomes the Meetings section](02-meetings/MTG-1-meetings-section.md) | P0 |
| MTG-2 | Meetings | [Sectioned recording (3–10 min) + star bubble](02-meetings/MTG-2-sections-star-bubble.md) | P0 |
| MTG-3 | Meetings | [Live preview, intermediate summaries and custom commands](02-meetings/MTG-3-live-preview-intermediate.md) | P1 |
| MTG-4 | Meetings | [Stereo dual-mic mode with auto-selection and separation pipeline](02-meetings/MTG-4-stereo-dual-mic.md) | P0 |
| MTG-5 | Meetings | [Rolling cache: record up to 2 h into the past (opt-in)](02-meetings/MTG-5-rolling-cache.md) | P1 |
| NAV-1 | Navigation | [Main tabs Meetings + Threads, everything else under Platform](03-navigation/NAV-1-navigation.md) | P0 |
| THR-1 | Threads | [Voice commands attach to an existing or a new thread](04-threads/THR-1-voice-threads.md) | P1 |
| THR-2 | Threads | [T3-style threads view with per-project categories](04-threads/THR-2-thread-categories.md) | P1 |
| INS-1 | Insights | [Insights with STT, LLM and subscription telemetry](05-insights/INS-1-insights-telemetry.md) | P1 |
| BRD-1 | Branding/UI | [Rename to Personal Assistant + new logo](06-branding-ui/BRD-1-rename-logo.md) | P0 |
| BRD-2 | Branding/UI | [Own look, accessible relevant tabs, better animations](06-branding-ui/BRD-2-look-animations.md) | P2 |
| REL-1 | Release | [Staging build with all issues verified](07-release/REL-1-staging.md) | P0 |

## Source and license rules for ports
- New Media Sprachassistenten is proprietary (© NewMedia): its behavior, algorithms and constants are **reimplemented** from the specs here; no source files are copied.
- The dual-mic separator project (Apache-2.0, the user's own) is ported with its `LICENSE`/`NOTICE` (incl. bundled ONNX Runtime Web MIT, vad-web ISC, Silero MIT).
- T3 Code (MIT): small pure helpers/shapes may be ported with the MIT notice; never its names, logos or visual trade dress.
