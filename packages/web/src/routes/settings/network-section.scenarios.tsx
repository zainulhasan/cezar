import type { ProxyStateResponse, ProxySettings } from '@open-mercato/cezar-api-client'

import { defineScenarios, type DesignApiRequest } from '../../../design/types'
import { ProxyCard } from './network-section'

// Synthetic proxy settings only.
const settings: ProxySettings = {
  enabled: true, type: 'http', host: 'proxy.example.com', port: 3128, username: 'sample', hasPassword: true, noProxy: 'internal.example.com,10.0.0.0/8',
}

export default defineScenarios({
  component: 'ProxyCard',
  tags: ['form', 'card'],
  scenarios: [
    { id: 'saved', label: 'Saved and on', render: () => <ProxyCard state={{ settings, environmentProxy: false }} /> },
    { id: 'empty', label: 'Nothing saved', render: () => <ProxyCard state={{ settings: null, environmentProxy: false }} /> },
  ],
  api(request: DesignApiRequest) {
    if (request.path === '/workspace/proxy/test') {
      return { results: [{ target: 'github', ok: true, ms: 182 }, { target: 'jira', ok: false, ms: 90, reason: 'sign-in' }] }
    }
    if (request.path !== '/workspace/proxy') return undefined
    const state: ProxyStateResponse = { settings, environmentProxy: false }
    return state
  },
})
