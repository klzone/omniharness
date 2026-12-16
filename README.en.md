# OmniDesk Professional

[中文](README.md) | [English](README.en.md)

A local-first AI Professional workbench for individuals: it turns work records, reviews, tasks, scheduling, document writing, and knowledge accumulation into a traceable, reviewable, archivable workflow, with a chat-first home screen. Your data stays on your own computer, and the model is just a replaceable execution engine.

## What it is

OmniDesk is not a generic chat app, and it is not a reskinned DSH client. It is organized around "one person doing professional work over the long term":

- A work record is not a chat log — it is a traceable entry with a date, category, source, and status.
- A task is not a to-do item — it is a work object with importance, urgency, scheduling, and provenance.
- Writing is not one-shot generation — it is a full pipeline: requirement parsing, material collection, outline confirmation, section-by-section drafting, fact checking, review and revision, finalization, and archiving.
- Knowledge is not ad-hoc Q&A — it is a four-layer, rebuildable library: Raw, Wiki, Governance, and Index.
- Every write, finalization, archive, and status change requires your confirmation. AI only produces candidates and suggestions.

## Features

### Home chat

- Chat is the single entry point: pick a scene, attach materials and files, and the model drafts from the files you explicitly select.
- Execution is shown as a timeline of thinking and tool calls, expandable after the fact. Conversations can branch (native DSH session/fork), be resumed, and live in a dedicated history view.
- When the engine does not report token usage, the UI honestly shows "—" instead of estimating.

### Records and reviews

- Quick notes and a week view: capture the day's work first; the host persists it before any AI analysis runs.
- Weekly, monthly, quarterly, and annual reviews: aggregate work records into structured retrospectives, archived and browsable.
- Records and tasks link both ways: candidates are extracted from records, and land in the task store only after your confirmation, provenance intact.

### Tasks and scheduling

- Quadrant view (Eisenhower matrix): organize tasks by importance and urgency. AI suggests importance/urgency; values are written only after confirmation and can be overridden manually.
- Smart scheduling: proposes schedules from your working hours and daily capacity; locked and confirmed slots are never overwritten, and conflicts are surfaced explicitly.
- Project tracking: items, owner aliases, progress, and overdue flags. Projects link tasks, records, and materials, and can produce project reviews.

### Writing and materials

- Material basket: ten material categories with review status, quoted originals, and source locations, cross-linked with tasks, projects, and knowledge.
- AI writing workbench: requirement parsing, material collection, outline confirmation, section drafting, fact checking (eight conclusion types), ten-dimension review, a draft layer, and version snapshots with rollback. Light writing and serious-material modes.
- Four export formats: Markdown, Word (official-document styling), PDF (reading layout), and WeChat-article HTML. Finalized documents can be archived into the knowledge base explicitly.
- Personal style cards: distilled from your finalized documents; candidates take effect only after you confirm them.

### Knowledge base

- Four layers: Raw (original material), Wiki (structured knowledge), Governance (review records), Index (rebuildable index).
- Import (with a raw-inbox review queue), manual review, conflict resolution, quality and staleness checks, backlinks, and a knowledge graph.
- Work records and tasks stay in a local scratch layer and are never mixed into knowledge retrieval automatically.

### Reading room

- Local bookshelf: import books, annotate (highlights, bookmarks, thought fragments), write notes, and track reading time and streaks.
- RSS subscriptions: grouped feeds, favorites, and read management, listed alongside the bookshelf as an input source.

### Habits and consolidation

- Habit cards: reusable rule cards (banned phrases, paragraph length limits, and more), checked automatically before each chat submission.
- Daily consolidation: on a schedule, the day's conversations are condensed into a digest, producing candidate cards and open questions for you to decide.

### Models and permissions

- Bring your own endpoint: OpenAI-compatible APIs, with permissions partitioned into local / private / public. Everything is denied by default and enabled per category by you in Settings.
- Direct model catalog reads, reasoning-effort declarations, and switch pre-checks. Switching profiles assembles assets automatically and installs missing plugins in the background.
- Red-line scanning and privacy masking run before model calls; tool inputs and results never enter general-purpose logs.

## Design principles

1. **Confirmation-based**: AI produces candidates, suggestions, and drafts; writes, finalization, archiving, and status changes are triggered by people. Unconfirmed content never enters the trusted set.
2. **Data honesty**: no data means an empty state. No placeholder numbers, no template stitching passed off as model output, and unknown metrics are shown as unknown.
3. **Files first**: data lives in readable, backup-friendly local directories. Files and Git are the preferred carriers for state, knowledge, and evaluation assets.
4. **Replaceable engine**: DSH is merely the currently pinned execution engine. Its Runtime is never modified, and its private formats or UI are not the product boundary.
5. **Verifiable**: every change is backed by source, builds, tests, and acceptance records; key conclusions keep traceable review records.

## Status

Current version: 0.2.89, still under active development. Product direction lives in [GOALS.md](GOALS.md); key architectural decisions in [docs/decisions.md](docs/decisions.md).

## Install and run

Grab the latest build from [Releases](https://github.com/klzone/omniharness/releases): a universal macOS .dmg and a Windows x64 installer.

The installers bundle the DSH runtime and Python dependencies. You need Node.js 24.9+ and Python 3.10+ on the system; the first launch runs a dependency self-check and clearly reports anything missing. The macOS build is not signed/notarized; if Gatekeeper blocks the first launch, right-click the app and choose Open.

Run from source:

    git clone https://github.com/klzone/omniharness.git
    cd omniharness && scripts/setup.sh
    scripts/omnidesk-dev.sh

You must configure a model endpoint (OpenAI-compatible). Without one the app still starts; model-dependent features are simply unavailable.

## Architecture

| Layer | Tech | Responsibility |
| --- | --- | --- |
| Desktop shell | Tauri 2 + React + TypeScript | Window, scene pages, chat and workbench UI |
| Host | Rust | Task lifecycle, write-confirmation final gate, permission checks, process management |
| Adapter | Python | DSH Web-API/ACP channels, event normalization, session recovery |
| Engine | DSH (pinned, unmodified core) | Model calls, tool execution, sessions |

The frontend is split by domain (`types/`, `api/`, `settings/`, `shell/`). On the Rust side, 333 IPC commands live in 13 domain modules under `commands/`, with shared host state and the engine-call guard in `host_runtime.rs`. The data root is a local OmniDesk directory (threads, artifacts, config, logs); the repository never stores user data.

## Data and safety

- Real business material, credentials, and session logs never enter Git; a sensitive-term scan runs before every commit.
- Model permissions are partitioned into local / private / public, denied by default, enabled per category by you, and enforced by the host at submission time.
- Sensitive content is scanned and masked before writes and model calls; tool inputs and results stay out of general-purpose logs.
- Case handling, lead triage, personal profiling, evaluations of specific individuals, and automated disposition judgments are out of scope for this workbench.

## Project boundaries

- The DSH Runtime under `runtime/` is never modified; DSH upgrades are regression-tested on a copy first.
- No generic agent platform, plugin marketplace, or microservice architecture; expansion follows real usage evidence.
- AI output is never treated as deterministic computation. The model only assists with explanation and drafting; people review and finalize.

## Docs

- [GOALS.md](GOALS.md): product direction and phase goals (Chinese)
- [docs/OmniDesk-Storage-Map.md](docs/OmniDesk-Storage-Map.md): storage map for work records, writing, knowledge, artifacts, and exports (Chinese)
- [docs/decisions.md](docs/decisions.md): architecture decisions (Chinese)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): technical architecture (Chinese)
- [CHANGELOG.md](CHANGELOG.md): release notes

## License

OmniDesk's own code (`desktop/`, `engine/`, `skills/`, `docs/`, etc.) is licensed under the [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). Free for personal, educational, research, and noncommercial use; internal company use, client delivery, paid products, SaaS, resale, and white-labeling require a commercial license — see [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).

The DeepSeek Harness in `runtime/` and its dependencies remain under their own licenses; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
