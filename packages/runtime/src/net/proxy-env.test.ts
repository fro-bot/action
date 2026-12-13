import {describe, expect, it} from 'vitest'
import {isLoopbackEndpoint, pickProxyEnv, proxyEnvFor} from './proxy-env.js'

describe('isLoopbackEndpoint', () => {
  it.each([
    ['http://127.0.0.1:4318/v1/traces', true],
    ['http://127.8.9.10/v1/traces', true],
    ['http://localhost:4318/v1/traces', true],
    ['http://[::1]:4318/v1/traces', true],
    ['https://127.0.0.1/v1/traces', true],
    ['http://localhost./v1/traces', true],
    ['http://[::ffff:127.0.0.1]/v1/traces', true],
    ['http://[::ffff:7f00:1]/v1/traces', true],
    ['http://[::ffff:7fff:ffff]/v1/traces', true],
    ['http://[::ffff:10.0.0.1]/v1/traces', false],
    ['http://[::ffff:a00:1]/v1/traces', false],
    ['http://[::ffff:8000:1]/v1/traces', false],
    ['http://localhost.example.com./v1/traces', false],
    ['https://collector.example.com/v1/traces', false],
    ['http://128.0.0.1/v1/traces', false],
    ['http://10.0.0.1/v1/traces', false],
    ['http://[::2]/v1/traces', false],
    ['http://localhost.example.com/v1/traces', false],
    ['not a url', false],
  ])('classifies %s as loopback: %s', (url, expected) => {
    expect(isLoopbackEndpoint(url)).toBe(expected)
  })
})

describe('pickProxyEnv', () => {
  it('keeps only the six proxy settings and NODE_EXTRA_CA_CERTS that are set, and nothing else', () => {
    // #given an environment with proxy settings, an empty one and unrelated variables
    const env = {
      HTTP_PROXY: 'http://proxy.example:8080',
      no_proxy: '.corp.example',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
      HTTPS_PROXY: '',
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'secret',
    }

    // #then the proxy settings and the CA bundle path are kept
    expect(pickProxyEnv(env)).toEqual({
      HTTP_PROXY: 'http://proxy.example:8080',
      no_proxy: '.corp.example',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
    })
    expect(pickProxyEnv({PATH: '/usr/bin'})).toEqual({})
  })
})

describe('proxyEnvFor', () => {
  it('is undefined without an HTTP(S) proxy, even when NO_PROXY is set', () => {
    expect(proxyEnvFor({})).toBeUndefined()
    expect(proxyEnvFor({NO_PROXY: 'a', HTTP_PROXY: ''})).toBeUndefined()
  })

  it('carries all six settings when a proxy is set', () => {
    expect(proxyEnvFor({https_proxy: 'http://p:1', NO_PROXY: 'a'})).toEqual({
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      NO_PROXY: 'a',
      http_proxy: undefined,
      https_proxy: 'http://p:1',
      no_proxy: undefined,
    })
  })
})
