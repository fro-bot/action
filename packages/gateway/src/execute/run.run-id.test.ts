import {beforeEach, describe, expect, it, vi} from 'vitest'

import {
  awaitLaunchWorkRun,
  makeDeps,
  makeInMemoryRequest,
  mockRunOpenCodeCoreV2,
  setupHappyPath,
} from './test-helpers.js'

// ---------------------------------------------------------------------------
// The run id must reach the execution core, which keys the run's wait reason on it.
// ---------------------------------------------------------------------------

describe('run id hand-off to the execution core', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('passes the admitted run id to runOpenCodeCoreV2', async () => {
    // #given
    const {launchWork} = await import('./run.js')
    setupHappyPath()
    const request = makeInMemoryRequest()
    const deps = makeDeps()

    // #when
    const admission = await awaitLaunchWorkRun(launchWork, request, deps)

    // #then
    const runId = admission.accepted === true ? admission.runId : undefined
    expect(runId).toBeDefined()
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledWith(expect.objectContaining({runId}))
  })
})
