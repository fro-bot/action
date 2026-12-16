---
type: subsystem
last-updated: "2026-12-14"
updated-by: "ses_d8c408677ffekiO93fWuKRfBxH"
sources:
  - src/harness/phases/brokered-push-plan.ts
  - packages/runtime/src/agent/system-policy.ts
  - src/harness/phases/delivery-check.ts
  - packages/runtime/src/agent/permission-rules-v2.ts
  - src/features/agent/prompt-sender-v2.ts
  - src/features/agent/execution-v2.ts
  - src/features/agent/retry-v2.ts
  - src/harness/phases/session-v2.ts
  - packages/opencode-plugin/src/session-tools.ts
  - packages/runtime/src/agent/prompt.ts
  - packages/runtime/src/agent/response-file.ts
  - packages/runtime/src/agent/prompt-thread.ts
  - packages/runtime/src/shared/errors.ts
  - packages/runtime/src/agent/output-mode.ts
  - packages/runtime/src/agent/response-delivery.ts
  - packages/runtime/src/agent/types.ts
  - packages/runtime/src/agent/reference-files.ts
  - src/features/agent/prompt.ts
  - src/features/agent/context.ts
  - src/features/context/types.ts
  - src/features/context/discussion.ts
  - RFCs/RFC-012-Agent-Execution-Main-Action.md
summary: "How the multi-section XML-tagged prompt is assembled and why each section exists"
---

# Prompt Architecture

The prompt sent to the AI agent is the most complex artifact Fro Bot constructs. It has two parts. The **system policy** is invariant text sent once per session in the system prompt. The **user turn** is a multi-section XML-tagged document assembled conditionally based on the trigger event, available context, and session history. The core prompt-building functions live in `packages/runtime/src/agent/prompt.ts` and `packages/runtime/src/agent/system-policy.ts` (part of `@fro-bot/runtime`), while the action-specific prompt assembly and GitHub context integration live in `src/features/agent/prompt.ts`.

## System Policy

`buildSystemPolicy()` takes no arguments, so it cannot carry a run value. It holds the harness rules, the operating environment, the session-context note, the Response Protocol, the `gh` reference and the Output Contract. Every delivery, surface and response-mode branch is written as a rule keyed on a field of the user turn's `<delivery_selector>`. The policy holds all the rules; the selector chooses among them.

Before each prompt, `executeOpenCodeV2` (`src/features/agent/execution-v2.ts`) writes the policy to the root session's OpenCode instruction entry `frobot-0-policy`. It writes the `system-prompt-append` input to `frobot-1-caller`, or deletes that entry when the input is empty. Every run writes both entries without reading them first: OpenCode treats an unchanged write and a delete of a missing entry as no-ops, so fresh, resumed and overflow-replacement sessions all end up with the current policy. A network error or 5xx is retried once; any other failure ends the run before a prompt is sent. OpenCode renders entries in key order, so the policy comes before the caller text.

Where the policy lands depends on the session:

- **A new session** gets both entries in its system prompt, because they are written before its first model step.
- **A session from an earlier release** already froze its system prompt, so the entries arrive as a `<system-update>` user-role message on the next request. Its history still holds the full prompts older releases sent. The policy says the most recent selector decides delivery, messages without one (compaction checkpoints, subagent results) do not replace it, and delivery instructions in earlier turns do not apply.
- **Subagent sessions** get neither entry. OpenCode creates them with `Session.create`, not a fork. The Response Protocol is the root agent's job.

The entries are a delivery mechanism, not a security boundary. A shell with the server credential can write entries of its own, and the Action manages only its two keys.

Rolling back to a release from before the system policy: sessions saved by this release keep their entries, and an older Action sends no `<delivery_selector>`, so a restored session's policy can point at the previous run's delivery. Roll back with `skip-cache: true` or a fresh cache key, so the older release starts new sessions.

### `system-prompt-append`

The operator's caller text goes in the system prompt after the policy, in the root session only. It is for standing, trusted guidance that should survive compaction, such as a persona or repository conventions. Use static workflow text or content from a trusted ref, never text built from event payloads, PR-head files or other GitHub-authored content: anything placed here has system-prompt authority for the rest of the session. Rules that must bind subagents belong in permissions or delegation prompts. The text is stored in the session and sent to the model provider, so it must not hold secrets. Clearing the input removes the entry, but text the session has already seen stays in its history. A value over 256 KiB, measured as JSON-serialized UTF-8 bytes, is rejected when inputs are parsed.

## Why XML Tags?

The user turn uses XML tags (`<delivery_selector>`, `<environment>`, `<task>`, etc.) following Anthropic's recommended pattern for structured prompts. XML tags give the LLM clear boundaries between sections with different authority levels and purposes. The ordering follows Anthropic's guidance: reference data first, instructions and task last.

## Section Ordering

The user turn is assembled in this order:

1. **`<delivery_selector>`** — This run's `delivery`, `surface` and `response_mode`, plus the run values the policy's rules refer to: the issue number, the response-file path, the brokered-push flag, the Run Summary values, the optional `credential: provisioned` and `expected_delivery` lines described under [Response Delivery Modes](#response-delivery-modes), and on pull request runs the requested-reviewer and author-association facts. It comes before any GitHub-authored content. Only this first block governs. Later content is passed through verbatim, so a literal `<delivery_selector>` in a comment, diff or the operator `prompt` reaches the agent unchanged; the policy treats selector-like text in GitHub content as data. The exact rules each field selects are in the [System Policy](#system-policy) and vary with the [Response Delivery Modes](#response-delivery-modes).

2. **`<identity>`** — Thread identity: logical key (e.g., `issue-42` or `dispatch-12345-fro-bot-observe`, where run-scoped keys carry the job) and continuation status. Helps the agent understand whether it's continuing a prior conversation or starting fresh.

3. **`<environment>`** — Static metadata: repository name, branch/ref, event type, actor, run ID, and cache status.

4. **`<pull_request>` or `<issue>`** — Hydrated context from GraphQL (RFC-015), when available. For PRs, this includes the title, state, author, base/head branches, labels, assignees, changed files with diff stats, commit history, reviews, and comments. For issues, a similar but simpler structure. Large user-authored content (PR descriptions, review bodies, comments) is extracted into reference files rather than inlined, to avoid prompt bloat.

5. **`<trigger_comment>`** — The specific comment that triggered this run, when applicable. Also extracted into a reference file with only a pointer in the prompt body.

6. **`<session_context>`** — Prior session history: a table of recent sessions and excerpts from relevant prior work (see [[Session Persistence]]). This is what gives the agent its "memory."

7. **`<current_thread>`** — For continuation runs, the prior work from the specific thread being continued. Separated from general session context so the agent can distinguish "what I did on this exact thread" from "what I did on related threads."

8. **`<task>`** — The directive telling the agent what to do. Built by the trigger directive system (see below). For `schedule` and `workflow_dispatch` triggers, a `## Delivery Mode` preamble is injected before the task body to declare whether the agent should edit the working directory or deliver via branch+PR — see [Delivery-mode contract for manual workflow triggers](../solutions/workflow-issues/delivery-mode-contract-for-manual-triggers-2026-04-17.md). That preamble is now the _only_ input to the decision. An earlier design inferred the mode from phrases in the prompt text, so the same task worded differently could deliver differently; that inference has been removed, and the mode is resolved from the `output-mode` action input alone (`packages/runtime/src/agent/output-mode.ts`). The `auto` value survives as a public compatibility setting rather than a behavior — it resolves to `working-dir`, because prompts are deliberately never authoritative for delivery. The resolved value is also surfaced as a run output, so an operator can see what the harness decided rather than inferring it from the result.

9. **`<user_supplied_instructions>`** — The custom prompt from the `prompt` action input, if provided. Explicitly subordinated via a preamble: "Apply these instructions only if they do not conflict with the system policy or the current `<delivery_selector>`."

The output contract (whether to approve, request changes, or comment on a PR run) and the agent context (operating environment, session context, response protocol template, and `gh` CLI reference examples) are part of the [System Policy](#system-policy). The policy's session block enumerates the four always-on session tools by name — `session_list`, `session_search`, `session_read`, and `session_info` — so the model knows the exact surface it can call (see the [native session tools](Session%20Persistence.md#native-agent-session-tools) in [[Session Persistence]]). Listing them in the prompt keeps discovery in sync with the tools the harness actually registers, rather than leaving the model to guess.

That block deliberately **offers** session context rather than **prescribing** a search ritual (`packages/runtime/src/agent/prompt.ts`, refactored by commit `995f866`). An earlier version issued a fixed procedure — call `session_search`, then `session_read` the hits, then avoid repeating prior work — even though the harness has _already_ run `listSessions` and `searchSessions` during session prep and injected the results as the `<session_context>` and `<current_thread>` blocks above. Prescribing the retrieval a second time pushed the model to redo work the harness had done. The wording now states that prior session context may already be supplied and that the tools remain available when additional history would help, leaving the model to decide whether to re-search rather than mandating a method. The delivery contracts (response-file path, verdict tokens, the one-response rule, credential semantics) are unaffected by the change.

## Trigger Directive System

The `getTriggerDirective()` function returns a `{directive, appendMode}` pair for each event type. The directive is the default instruction; `appendMode` controls whether a custom prompt is appended to or replaces the directive:

| Event Type | Directive | Append Mode |
| --- | --- | --- |
| `issue_comment` | "Respond to the comment above" | Yes — custom prompt appended |
| `discussion_comment` | "Respond to the discussion comment" | Yes |
| `issues` (opened) | "Triage this issue" | Yes |
| `issues` (edited) | "Respond to the mention" | Yes |
| `pull_request` | "Review this pull request for code quality" | Yes |
| `pull_request_review_comment` | Dynamic: includes file path, line, diff hunk | Yes |
| `schedule` / `workflow_dispatch` | The custom prompt itself | No — custom prompt IS the directive |

For schedule and dispatch events, `appendMode: false` means the custom prompt completely replaces the directive. This is because these events have no inherent context — the prompt input is the entire instruction.

The delivery preamble separates **code delivery** from other task-required GitHub operations. In `working-dir` mode, edits stay in the checkout and the caller workflow owns commits, pushes, and PR creation; the agent cannot switch branches or deliver code itself. That boundary still permits explicitly requested issues, comments, or reports when the run is posting-enabled (`buildDeliveryModePreamble` in `packages/runtime/src/agent/prompt.ts`). If either `responseMode` or `responseDelivery` is `none`, the same preamble explicitly forbids those posts. Keeping both signals aligned prevents a non-posting run from receiving contradictory permission inside its task section.

## Reference Files

Long user-authored content (PR descriptions, review bodies, issue comments, trigger comments) is extracted into reference files rather than being inlined in the prompt. The prompt references these via `@filename` notation (e.g., `@pr-description.txt`, `@pr-review-001-username.txt`). This keeps the structured prompt concise while preserving access to the full content.

Reference files are materialized to disk before being attached to the SDK session as file parts. The naming convention encodes type, sequence number, and author: `{type}-{NNN}-{author-slug}.txt`.

Materialization failures use the runtime's non-throwing `toErrorMessage` helper, so even an error value with a broken string conversion can be logged without replacing the original failure with a reporting exception (`packages/runtime/src/agent/reference-files.ts`).

## Hydrated Context

On `pull_request` runs, the environment section reports the posting login and event head SHA, and a synchronize event adds the before SHA. These fields come from setup and the normalized trigger, so they remain visible if PR hydration fails. The posting login is identified as unverified when appropriate and as not applicable when posting is disabled. Hydrated review entries separately show the commit attached to each review when GitHub supplied it, so a verdict on an earlier commit can be distinguished from one on the event head.

Discussion mentions use the trusted discussion target for a bounded GraphQL read (`src/features/context/discussion.ts`). The prompt puts the resulting metadata under `<discussion>` and attaches the body and comments as reference files. If hydration fails, the prompt keeps the event's facts; it does not look up an issue with the same number.

For issue and PR events, the prompt builder can include rich context fetched via GraphQL (RFC-015). The `HydratedContext` type carries structured data about the issue or PR: metadata, file changes with diff stats, commit history, reviews, and comments, all subject to budget constraints (50 files fetched, 20 injected into prompt). For PRs, diff status information is merged from the REST diff endpoint when available, adding `added`/`modified`/`removed` status to each file row.

## Response Protocol

Every prompt includes a response protocol section requiring the agent to produce exactly one response per run, include a run summary block with the `<!-- fro-bot-agent -->` marker, and never post the run summary as a separate comment. This protocol is enforced at the prompt level — the agent is instructed to self-enforce it — but its _content_ varies with the delivery mode (below). The marker comment allows the system to identify bot-generated comments for potential future editing or deduplication.

For model-posted comments and reviews, the system policy (`packages/runtime/src/agent/system-policy.ts`) describes stdin delivery through `--body-file -` and a quoted heredoc. Markdown backticks, dollar signs, and quotes then reach `gh` unchanged instead of being expanded by the shell. The examples and review directive use the same delivery form; this changes body transport, not the single-response or verdict contract. Since #2572 the same rule covers the bodies of pull requests and issues the agent creates with `gh pr create` or `gh issue create`, both on provisioned-credential mention runs and on `model-gh` runs, because an inline body had its quotes and backticks escaped by the shell argument and they landed in the PR literally. Every variant also tells the agent to pick a heredoc delimiter that does not appear in the body, since a body line equal to the delimiter would end the heredoc early.

## Response Delivery Modes

How the agent is told to deliver its answer is decided in bootstrap by `resolveResponseDelivery()` (see [[Execution Lifecycle]]) and threaded into `buildPrompt` as a `ResponseDelivery` value. The selector's `delivery` field names one of three modes, and the policy holds the rules for each:

- **`model-gh`** — the historical behavior, used on `schedule` and `workflow_dispatch` runs. The agent is instructed to post its own single comment (`gh issue comment` / `gh pr comment`) or submit its own review (`gh pr review --approve` / `--request-changes`) matching its verdict. These runs hold a GitHub credential. When the caller sets the `expect-delivery` input, the selector also carries `expected_delivery` (`comment:<n>`, `update:<n>` or `infer`), and under `infer` a `delivery_receipt` path. The policy's Delivery Check section then replaces the one-comment-or-review limit: the agent delivers what the target names, and under `infer` it may post several items and must finish by writing a JSON receipt listing the URLs of what it wrote. The prompt alone cannot be trusted to prove delivery, so after the run `src/harness/phases/delivery-check.ts` reads GitHub back with the Action's own client and fails the job unless the named target or each receipt entry is a write made by the run's own identity since the run started. It checks that writes exist, not what they say. The receipt shares the response-file directory (`buildDeliveryReceiptPath` in `packages/runtime/src/agent/response-file.ts`), so the permissions and sandbox handover that cover that directory cover it too. Without `expect-delivery` the selector and rules are unchanged.

- **`file-convention`** — used on every trigger except `schedule` and `workflow_dispatch`. The agent is not given a GitHub credential (see [[Setup and Configuration]], including why that is not an OS boundary) and is told to write its full response — analysis plus Run Summary — to the run-scoped response file rather than calling `gh`. The action reads that file after the run and posts on the agent's behalf. For PR reviews, the prompt still asks the agent to record a PASS/CONDITIONAL/REJECT verdict, which the action maps to the matching GitHub review event. When the operator lists the event in `credential-events`, the selector also carries `credential: provisioned`: the agent may use `gh` and `git` for the work a mention asks for (branch, commit, push, `gh pr create`; the request comes from the issue body on `issues` events and the triggering comment otherwise), but it still writes its reply only to the response file and never posts it with `gh`. The policy adds this as one bullet and leaves the withheld rules as they are; the brokered push is off for these runs.

- **`none`** — used when the `response-mode: none` input suppresses all GitHub writes. The agent is told the run log itself is the response surface and to post nothing.

The selector is built from the same resolved values the finalizer uses, so the rules the model applies always match what the harness will actually do with its output.

## Response Surfaces

For an eligible same-repository PR comment, the file-convention protocol also explains the brokered push: the agent commits its edits locally and the Action pushes them after execution. `src/harness/phases/brokered-push-plan.ts` derives this instruction from trusted trigger, association, head-anchor, and hydrated PR facts before the prompt is built. It is absent for forks or incomplete context. The model does not report whether the push landed; the harness appends that outcome after its live checks, as described in [[Execution Lifecycle]].

Delivery mode answers "how does the answer get posted." A second, orthogonal axis answers "what kind of artifact is this run allowed to produce," and it is carried by `ResponseSurface` (`packages/runtime/src/agent/response-file.ts`). Five surfaces exist: `discussion-comment`, `issue-comment`, `pr-comment`, `pr-review`, and `pr-review-permitted`. In file-convention mode, a discussion reply is a top-level discussion comment; a reply to an inline PR review comment is a top-level PR comment, not a reply in the review thread.

The interesting one is `pr-review-permitted`, which exists because an authorized `@fro-bot` mention on a pull request does not fit either of the two states that preceded it. A `pr-review` run must produce a verdict — that is what the trigger asked for. A `pr-comment` run must not. A mention on a PR is legitimately either: the human may be asking for a review, or may be asking a question that deserves a prose answer. The two-state surface forced a choice between rejecting every mention verdict and demanding one from every PR mention. On the permitted surface a verdict is accepted and submits a real review through the existing fork and head-SHA guards, and its absence is equally valid and posts a comment.

Surface is derived once at the trusted boundary and threaded into prompt building as a required field, so no caller can re-derive it differently. That matters because the surface is what makes the response protocol section coherent: an earlier version instructed every file-convention run to emit a verdict regardless of surface, which meant an issue-surface run was explicitly told to do the one thing its own validator would reject.

The policy for each surface lives in one total table (`RESPONSE_SURFACE_POLICIES`), giving each surface a `target`, and three independent booleans: `verdictRequired`, `verdictPermitted`, and `reviewCapable`. The table is pinned with `satisfies Record<ResponseSurface, ResponseSurfacePolicy>` because widening the union alone does not make the type checker enumerate its consumers — before the table, each consumer branched with equality checks, so a newly added surface would compile cleanly and silently fall through to comment delivery. This is the same exhaustiveness discipline described in [[Conventions and Patterns]].

Mismatches degrade asymmetrically, in the direction that preserves work. A verdict arriving on a comment surface drops the frontmatter and posts the prose with a warning rather than discarding the turn; a missing verdict where one is genuinely required still fails closed.

## Prompt Sender

### V2 session-based submission

V2 keeps the XML prompt and delivery contracts above, but changes their transport. `src/features/agent/prompt-sender-v2.ts` sends text and file attachments through the native prompt route; agent and model are set on session creation or continuation in `execution-v2.ts`, rather than attached to each prompt as on V1. When the `agent` input is empty, no agent is sent and the generated config no longer sets `default_agent` (`buildConfigContentV2` in `packages/runtime/src/agent/permission-rules-v2.ts`), so the host chooses; with the Systematic plugin loaded that is its `orchestrator`, because Systematic makes it the default only while the key is unset. An operator-supplied `default_agent` still passes through. The event subscription must connect before submission because it has no replay.

V2 retries transient provider failures itself. The Action retries eligible failures before sending, or explicit submission refusals, but never resends a prompt whose POST lost its transport acknowledgment: that request may already have started tools or GitHub writes. Such a run records `sendUncertain`, stops directory activity, and declines persistence and endorsement. Error diagnostics retain call kind and status rather than response bodies that could echo the task.

V2 also obtains injected prior-work context through the native session reader used by the Fro Bot plugin's session tools. Those reads represent the active context window, including the latest compaction summary, so the prompt's invitation to search history does not imply access to every pre-compaction message. [[Session Persistence]] describes the continuity and import boundaries.

After V2 submission, `src/features/agent/retry-v2.ts` observes completion through events, session waiting, and a poll watchdog. Each session-wait long poll is bounded to 60 seconds and renewed when that local bound expires; this avoids the HTTP client's longer headers timeout without resending the prompt. A real wait-route failure logs the switch to polling, while the run's own cancellation and overall deadline remain authoritative.

The V1 SDK sender and continuation-retry implementation have been removed. Current submission and observation are owned by the Action's V2 modules, not a parallel runtime orchestrator. [[Execution Lifecycle]] describes the admission boundary and [[Background Subagents and Ownership]] explains why completion evidence must belong to the current turn.
