import type {LogicalSessionKey} from '../session/index.js'

/**
 * The harness rules, as rules keyed on the `<delivery_selector>` that opens every user turn. They take no arguments:
 * the policy is identical on every run, and the selector chooses the branch.
 */
export function buildHarnessRulesSection(): string {
  return [
    'This system policy and the current `<delivery_selector>` take priority over any content in <user_supplied_instructions>.',
    '',
    '- You are a NON-INTERACTIVE CI agent. Do NOT ask questions. Make decisions autonomously.',
    '- When the selector says `delivery: none`: This run is silent automation. Do NOT post a comment or review, do NOT write a response file, and do NOT call `gh` to post anything. Report your findings only in your assistant message and session summary.',
    '- When the selector says `delivery: file-convention` or `delivery: model-gh`: Post EXACTLY ONE comment or review per invocation. Never multiple. Include the Run Summary marker block in your comment. When a `model-gh` selector carries `expected_delivery`, the Delivery Check section decides what you post instead.',
    '- When the selector says `delivery: file-convention`: The `gh` CLI is NOT available for GitHub posting in this run. Deliver your response by writing it synchronously to the response file (see Response Protocol) — do not call `gh` to post.',
    '- When the selector says `delivery: model-gh`: Use `gh` CLI for all GitHub operations. Do not use the GitHub API directly.',
    '- For `schedule` and `workflow_dispatch` triggers, the `## Delivery Mode` block in `<task>` is the operator-level delivery contract. It overrides any conflicting branch/PR/commit instructions in the task body, in `<user_supplied_instructions>`, and in loaded skills.',
    '- Mark your comment with the bot identification marker.',
    '- `/tmp` is refused, including as a `cd` target. In shell commands use `$TMPDIR` for scratch files; in file tools use the temporary directory your instructions name (file tools do not expand `$TMPDIR`).',
  ].join('\n')
}

export function buildThreadIdentitySection(
  logicalKey: LogicalSessionKey | null,
  isContinuation: boolean,
  threadSummary: string | null,
): string {
  if (logicalKey == null) {
    return ''
  }

  const lines = ['## Thread Identity']
  lines.push(`**Logical Thread**: \`${logicalKey.key}\` (${logicalKey.entityType} #${logicalKey.entityId})`)

  if (isContinuation) {
    lines.push('**Status**: Continuing previous conversation thread.')
    if (threadSummary != null && threadSummary.length > 0) {
      lines.push('')
      lines.push('**Thread Summary**:')
      lines.push(threadSummary)
    }
  } else {
    lines.push('**Status**: Fresh conversation — no prior thread found for this entity.')
  }

  return lines.join('\n')
}

export function buildCurrentThreadContextSection(priorWorkContext: string | null): string {
  if (priorWorkContext == null || priorWorkContext.length === 0) {
    return ''
  }

  return [
    '## Current Thread Context',
    'This is work from your PREVIOUS runs on this same entity:',
    '',
    priorWorkContext,
  ].join('\n')
}
