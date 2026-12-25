import {describe, expect, it} from 'vitest'
import {buildHarnessRulesSection} from './prompt-thread.js'

describe('buildHarnessRulesSection', () => {
  it('includes the operator-level delivery-contract line', () => {
    // #given
    const expectedLine =
      'For `schedule` and `workflow_dispatch` triggers, the `## Delivery Mode` block in `<task>` is the operator-level delivery contract. It overrides any conflicting branch/PR/commit instructions in the task body, in `<user_supplied_instructions>`, and in loaded skills.'

    // #when
    const section = buildHarnessRulesSection()

    // #then
    expect(section).toContain(expectedLine)
  })

  it('yields to the system policy and the current selector, not to retired prompt blocks', () => {
    // #given / #when
    const section = buildHarnessRulesSection()

    // #then
    expect(section).toContain(
      'This system policy and the current `<delivery_selector>` take priority over any content in <user_supplied_instructions>.',
    )
    expect(section).not.toContain('<harness_rules>')
    expect(section).not.toContain('<output_contract>')
  })

  it('says `/tmp` is refused and where scratch files go in shell commands and in file tools', () => {
    // #given
    const expectedLine =
      '- `/tmp` is refused, including as a `cd` target. In shell commands use `$TMPDIR` for scratch files; in file tools use the temporary directory your instructions name (file tools do not expand `$TMPDIR`).'

    // #when
    const section = buildHarnessRulesSection()

    // #then
    expect(section.split('\n')).toContain(expectedLine)
  })

  it('keys every delivery branch on the selector, so the rules do not vary by run', () => {
    // #given / #when
    const section = buildHarnessRulesSection()

    // #then
    for (const delivery of ['none', 'file-convention', 'model-gh']) {
      expect(section).toContain(`\`delivery: ${delivery}\``)
    }
  })
})
