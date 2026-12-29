import type { ProxyStateResponse, SetProxyInput, TestProxyInput, TestProxyResponse } from '@open-mercato/cezar-api-client'

import { cez, unwrap } from './client'

/** Settings > Network. */
const proxy = () => cez.api.v1.workspace.proxy
const PATH = '/workspace/proxy'

export const proxyKey = ['workspace', 'proxy'] as const

export async function getProxy(opts?: { signal?: AbortSignal }): Promise<ProxyStateResponse> {
  return unwrap(await proxy().$get({}, { init: { signal: opts?.signal } }), PATH)
}

export async function saveProxy(input: SetProxyInput): Promise<ProxyStateResponse> {
  return unwrap(await proxy().$put({ json: input }), PATH)
}

export async function removeProxy(): Promise<ProxyStateResponse> {
  return unwrap(await proxy().$delete({}), PATH)
}

export async function testProxy(input: TestProxyInput): Promise<TestProxyResponse> {
  return unwrap(await proxy().test.$post({ json: input }), `${PATH}/test`)
}
