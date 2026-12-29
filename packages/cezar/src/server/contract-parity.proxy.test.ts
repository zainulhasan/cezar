import { hc, type InferRequestType, type InferResponseType } from 'hono/client';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type {
  proxyStateResponseSchema, setProxyInputSchema, testProxyInputSchema, testProxyResponseSchema,
} from '@open-mercato/cezar-contract';
import type { AppType } from './app-type.ts';

/** `packages/contract/src/proxy.ts` must describe EXACTLY what the routes send and accept. */
describe('src/contract/proxy.ts matches the proxy routes exactly', () => {
  const client = hc<AppType>('http://127.0.0.1');

  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Assert<T extends true> = T;
  type Proxy = typeof client.api.v1.workspace.proxy;
  type State = z.infer<typeof proxyStateResponseSchema>;

  type _Checks = [
    Assert<Mutual<State, InferResponseType<Proxy['$get'], 200>>>,
    Assert<Mutual<State, InferResponseType<Proxy['$put'], 200>>>,
    Assert<Mutual<State, InferResponseType<Proxy['$delete'], 200>>>,
    Assert<Mutual<z.input<typeof setProxyInputSchema>, InferRequestType<Proxy['$put']>['json']>>,
    Assert<Mutual<z.infer<typeof testProxyResponseSchema>, InferResponseType<Proxy['test']['$post'], 200>>>,
    Assert<Mutual<z.input<typeof testProxyInputSchema>, InferRequestType<Proxy['test']['$post']>['json']>>,
  ];

  it('is enforced by the compiler', () => {
    const checked: _Checks | undefined = undefined;
    expect(checked).toBeUndefined();
  });
});
