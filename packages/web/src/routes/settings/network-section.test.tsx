import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiScope, type ProxySettings } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { NetworkSection } from './network-section'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(() => { cleanup(); setApiScope(null); vi.unstubAllGlobals() })

const SAVED: ProxySettings = { enabled: true, type: 'http', host: 'proxy.test', port: 3128, username: 'me', hasPassword: true, noProxy: '' }

function setup(settings: ProxySettings | null) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    const reply = url.endsWith('/test')
      ? { results: [{ target: 'github', ok: true, ms: 5 }, { target: 'jira', ok: false, ms: 1, reason: 'sign-in' }] }
      : { settings, environmentProxy: false }
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  render(<QueryClientProvider client={createQueryClient()}><NetworkSection /></QueryClientProvider>)
  const sent = (method: string) => calls.filter((call) => call.method === method)
  return { sent }
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const button = (name: string) => screen.getByRole('button', { name })

describe('Network settings', () => {
  it('tests and saves a new proxy', async () => {
    const { sent } = setup(null)
    await screen.findByLabelText('Host')
    expect(button('Save')).toHaveProperty('disabled', true)
    type('Host', 'proxy.test')
    type('Port', '3128')
    fireEvent.click(button('Test'))
    expect(await screen.findByText('GitHub: reached in 5 ms')).toBeTruthy()
    expect(screen.getByText('Jira: the proxy refused the username or password.')).toBeTruthy()
    expect(sent('PUT')).toHaveLength(0)
    fireEvent.click(button('Save'))
    await waitFor(() => expect(sent('PUT')).toHaveLength(1))
    expect(sent('PUT')[0]!.body).toEqual({ type: 'http', host: 'proxy.test', port: 3128, username: '', noProxy: '', enabled: true })
  })

  it('adds and removes bypass entries, reducing a URL to its host', async () => {
    const { sent } = setup({ ...SAVED, noProxy: 'old.test' })
    await screen.findByText('old.test')
    expect(screen.getByText('localhost')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove old.test' })).toBeNull()
    fireEvent.click(button('Edit'))
    type('Bypass the proxy for', 'no spaces/here')
    fireEvent.click(button('Add'))
    expect(screen.getByRole('alert').textContent).toContain('Not an address')
    type('Bypass the proxy for', 'https://jira.internal.test/browse/A-1')
    fireEvent.keyDown(screen.getByLabelText('Bypass the proxy for'), { key: 'Enter' })
    fireEvent.click(button('Remove old.test'))
    fireEvent.click(button('Save'))
    await waitFor(() => expect(sent('PUT')).toHaveLength(1))
    expect(sent('PUT')[0]!.body).toMatchObject({ noProxy: 'jira.internal.test' })
  })

  it('is read only until Edit, and switches off without sending the password', async () => {
    const { sent } = setup(SAVED)
    const host = await screen.findByLabelText('Host')
    expect(host).toHaveProperty('readOnly', true)
    fireEvent.click(screen.getByRole('switch', { name: 'Use this proxy' }))
    await waitFor(() => expect(sent('PUT')).toHaveLength(1))
    expect(sent('PUT')[0]!.body).toMatchObject({ enabled: false })
    expect(sent('PUT')[0]!.body).not.toHaveProperty('password')
    fireEvent.click(button('Edit'))
    expect(host).toHaveProperty('readOnly', false)
    type('Host', 'other.test')
    fireEvent.click(button('Cancel'))
    expect(host).toHaveProperty('value', 'proxy.test')
  })
})
