import {describe, expect, it} from 'vitest'
import {DEFAULT_PRUNING_CONFIG} from './constants.js'

describe('DEFAULT_PRUNING_CONFIG', () => {
  it('retains 50 sessions and 30 days, the defaults V2 pruning runs with', () => {
    // #given the default session retention
    // #when / #then
    expect(DEFAULT_PRUNING_CONFIG).toEqual({maxSessions: 50, maxAgeDays: 30})
  })
})
