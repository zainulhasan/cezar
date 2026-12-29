import { parseBypassList } from '@open-mercato/cezar-api-client'
import type { ProxyStateResponse, ProxyTestFailure, ProxyTestResult, ProxyType, ProxySettings } from '@open-mercato/cezar-api-client'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { NetworkIcon, XIcon } from 'lucide-react'
import { useState } from 'react'

import { getProxy, proxyKey, removeProxy, saveProxy, testProxy } from '@/api/proxy'
import { CenteredState } from '@/components/centered-state'
import { LoadingState, SettingsSkeleton } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toaster'
import { CardNote, FormRow, isCommitKey, SettingsCard } from './form-row'

/** Settings › Network: the outbound proxy. Edited as one form, so a half-typed address is never
 *  used; the on/off switch of a saved proxy is the one control that applies at once. */

const TYPES: Record<ProxyType, string> = { http: 'HTTP', https: 'HTTPS', socks5: 'SOCKS5' }
const TARGETS: Record<ProxyTestResult['target'], string> = { github: 'GitHub', jira: 'Jira' }
const FAILURES: Record<ProxyTestFailure, string> = {
  unreachable: 'could not reach the proxy. Check the host and port.',
  'sign-in': 'the proxy refused the username or password.',
  refused: 'the proxy refused the connection, or does not speak this proxy type.',
  timeout: 'no answer within 10 seconds.',
  failed: 'the request failed. Check the proxy type.',
}

export function NetworkSection() {
  const state = useQuery({ queryKey: proxyKey, queryFn: ({ signal }) => getProxy({ signal }) })
  if (state.isPending) return <LoadingState label="Loading network settings…"><SettingsSkeleton /></LoadingState>
  if (state.isError) return <CenteredState icon={<NetworkIcon />} tone="danger" heading="h2" title="Network settings did not load" subtitle={state.error.message} />
  return <ProxyCard state={state.data} />
}

interface Draft { type: ProxyType; host: string; port: string; username: string; password: string; noProxy: string }
const draftOf = (saved: ProxySettings | null): Draft => ({
  type: saved?.type ?? 'http', host: saved?.host ?? '', port: saved ? String(saved.port) : '',
  username: saved?.username ?? '', password: '', noProxy: saved?.noProxy ?? '',
})

const ALWAYS_DIRECT = ['localhost', '127.0.0.1', '::1']

/** The addresses that skip the proxy. Loopback is fixed; the rest are added and removed one by one. */
function BypassList({ value, editing, onChange }: { value: string; editing: boolean; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState('')
  const [rejected, setRejected] = useState<string | null>(null)
  const entries = parseBypassList(value).entries
  const add = () => {
    const added = parseBypassList(draft)
    if (added.invalid.length > 0) return setRejected(added.invalid.join(', '))
    onChange([...new Set([...entries, ...added.entries])].join(','))
    setDraft('')
    setRejected(null)
  }
  return (
    <FormRow stacked label="Bypass the proxy for" htmlFor={editing ? 'proxy-bypass' : undefined}
      description="localhost, 127.0.0.1 and ::1 are always direct. A domain covers its subdomains; a URL, IP address or range such as 10.0.0.0/8 also works.">
      <ul aria-label="Addresses that bypass the proxy" className="flex flex-wrap gap-1.5">
        {ALWAYS_DIRECT.map((entry) => (
          <li key={entry} className="rounded-md border border-dashed border-border px-2 py-0.5 font-mono text-meta text-muted-foreground">{entry}</li>
        ))}
        {entries.map((entry) => (
          <li key={entry} className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 font-mono text-meta">
            {entry}
            {editing ? (
              <button type="button" aria-label={`Remove ${entry}`} className="rounded text-muted-foreground hover:text-foreground"
                onClick={() => onChange(entries.filter((other) => other !== entry).join(','))}>
                <XIcon className="size-3" />
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {editing ? (
        <div className="flex gap-2">
          <Input id="proxy-bypass" value={draft} placeholder="jira.internal.example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            aria-invalid={rejected !== null} onChange={(event) => { setDraft(event.target.value); setRejected(null) }}
            onKeyDown={(event) => { if (isCommitKey(event)) { event.preventDefault(); add() } }} />
          <Button size="sm" variant="outline" disabled={!draft.trim()} onClick={add}>Add</Button>
        </div>
      ) : null}
      {rejected ? <p role="alert" className="text-meta text-destructive">Not an address: {rejected}</p> : null}
      {draft.trim() && !rejected ? <p className="text-meta text-muted-foreground">Press Add to include it before saving.</p> : null}
    </FormRow>
  )
}

export function ProxyCard({ state }: { state: ProxyStateResponse }) {
  const queryClient = useQueryClient()
  const saved = state.settings
  const [edit, setEdit] = useState<Draft | null>(null)
  const form = edit ?? draftOf(saved)
  const editing = edit !== null || saved === null

  const address = { type: form.type, host: form.host.trim(), port: Number(form.port), username: form.username.trim() }
  // The stored password belongs to the saved address; a new one needs its own.
  const keepsPassword = saved?.hasPassword === true && address.type === saved.type && address.host === saved.host
    && address.port === saved.port && address.username === saved.username
  const password = address.username && (form.password || !keepsPassword) ? { password: form.password } : {}
  const complete = address.host !== '' && Number.isInteger(address.port) && address.port >= 1 && address.port <= 65535

  const test = useMutation({ mutationFn: () => testProxy({ ...address, ...password }) })
  const store = (next: ProxyStateResponse) => queryClient.setQueryData(proxyKey, next)
  const save = useMutation({
    mutationFn: (enabled: boolean) => saveProxy({ ...address, ...password, noProxy: form.noProxy.trim(), enabled }),
    onSuccess: (next) => {
      store(next)
      setEdit(null)
      toast(next.settings?.enabled ? 'Proxy saved and on' : 'Proxy saved and off')
    },
    onError: (failure: Error) => toast(failure.message, { tone: 'danger' }),
  })
  const remove = useMutation({
    mutationFn: removeProxy,
    onSuccess: (next) => { store(next); setEdit(null); test.reset(); toast('Proxy removed') },
    onError: (failure: Error) => toast(failure.message, { tone: 'danger' }),
  })
  const change = (part: Partial<Draft>) => { setEdit({ ...form, ...part }); test.reset() }
  const busy = save.isPending || remove.isPending

  const field = (name: keyof Draft, label: string, props: React.ComponentProps<typeof Input> = {}) => (
    <FormRow label={label} htmlFor={`proxy-${name}`}>
      <Input id={`proxy-${name}`} className="w-full sm:w-72" value={form[name]} readOnly={!editing} autoCapitalize="none" autoCorrect="off" spellCheck={false}
        onChange={(event) => change({ [name]: event.target.value })} {...props} />
    </FormRow>
  )

  return (
    <SettingsCard title="Outbound proxy" description="GitHub (gh, git over HTTPS and cezar’s own requests), Jira and Linear go through it. Agents, webhooks and git over SSH do not.">
      {state.error ? <p role="alert" className="px-4 py-3 text-ui text-destructive">{state.error} Requests are blocked until this is fixed.</p> : null}
      <FormRow label="Use this proxy" htmlFor="proxy-enabled"
        description={saved?.enabled ? 'On.' : state.environmentProxy ? 'Off. The proxy variables cezar was started with apply.' : 'Off. Requests go directly.'}>
        <Switch id="proxy-enabled" checked={saved?.enabled ?? false} disabled={!saved || edit !== null || busy} onCheckedChange={(on) => save.mutate(on)} />
      </FormRow>
      <FormRow label={<span id="proxy-type">Type</span>}>
        <Select value={form.type} disabled={!editing} onValueChange={(type) => change({ type: type as ProxyType })}>
          <SelectTrigger aria-labelledby="proxy-type" className="w-full sm:w-72"><SelectValue /></SelectTrigger>
          <SelectContent>
            {Object.entries(TYPES).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      </FormRow>
      {field('host', 'Host', { placeholder: 'proxy.example.com' })}
      {field('port', 'Port', { inputMode: 'numeric', placeholder: form.type === 'socks5' ? '1080' : '3128' })}
      {field('username', 'Username', { placeholder: editing ? 'Optional' : 'None', autoComplete: 'off' })}
      {field('password', 'Password', {
        type: 'password', autoComplete: 'new-password', disabled: editing && !address.username,
        placeholder: keepsPassword ? 'Saved. Type to replace it.' : address.username ? '' : 'Needs a username',
      })}
      <BypassList value={form.noProxy} editing={editing} onChange={(noProxy) => change({ noProxy })} />

      <div className="flex flex-wrap gap-2 px-4 py-3">
        <Button size="sm" variant="outline" disabled={!complete || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
        {editing ? (
          <>
            <Button size="sm" disabled={!complete || busy} onClick={() => save.mutate(saved ? saved.enabled : true)}>Save</Button>
            {saved ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEdit(null); test.reset() }}>Cancel</Button> : null}
          </>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setEdit(draftOf(saved))}>Edit</Button>
        )}
        <span className="flex-1" />
        {saved || state.error ? <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => remove.mutate()}>Remove</Button> : null}
      </div>
      {test.isError ? <p role="alert" className="px-4 py-3 text-ui text-destructive">{test.error.message}</p> : null}
      {test.data ? (
        <ul aria-live="polite" className="space-y-1 px-4 py-3 text-ui">
          {test.data.results.map((result) => (
            <li key={result.target} className={result.ok ? 'text-success' : 'text-destructive'}>
              {TARGETS[result.target]}: {result.ok ? `reached in ${result.ms} ms` : FAILURES[result.reason ?? 'failed']}
            </li>
          ))}
        </ul>
      ) : null}
      <CardNote>Stored in ~/.cezar, the password encrypted.</CardNote>
    </SettingsCard>
  )
}
