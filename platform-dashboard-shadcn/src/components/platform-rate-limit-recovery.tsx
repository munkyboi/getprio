import { useCallback, useEffect, useState } from "react"
import { AlertTriangle, ArrowLeft, LoaderCircle, RefreshCw, ShieldCheck } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { platformRateLimitRecoveryApi, type PlatformRateLimitRecoveryStatus } from "@/lib/platform-api"

function errorStatus(error: unknown) {
  return error instanceof Error && "status" in error ? Number(error.status) : 0
}

function errorMessage(error: unknown) {
  const status = errorStatus(error)
  if (status === 403) return "A verified Platform Admin with Settings access is required. Complete MFA and sign in again if your session has changed."
  if (status === 409) return "The limit changed in another session. Refresh the current policy before saving again."
  if (status === 429) return "Recovery actions are temporarily limited. Wait for the retry window, then refresh."
  return error instanceof Error ? error.message : "The rate limit policy is unavailable."
}

export function PlatformRateLimitRecovery({ onBack, onSessionExpired }: Readonly<{
  onBack: () => void
  onSessionExpired: () => void
}>) {
  const [status, setStatus] = useState<PlatformRateLimitRecoveryStatus | null>(null)
  const [limit, setLimit] = useState("")
  const [duration, setDuration] = useState("15")
  const [reason, setReason] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const current = await platformRateLimitRecoveryApi.read()
      setStatus(current)
      setLimit(String(current.overrideLimit ?? current.baselineLimit))
    } catch (requestError) {
      if (errorStatus(requestError) === 401) onSessionExpired()
      else setError(errorMessage(requestError))
    } finally {
      setLoading(false)
    }
  }, [onSessionExpired])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const parsedLimit = Number(limit)
  const parsedDuration = Number(duration)
  const normalizedReason = reason.replace(/\s+/g, " ").trim()
  const validReason = normalizedReason.length >= 8 && normalizedReason.length <= 500 &&
    ![...normalizedReason].some(character => character.codePointAt(0)! < 32 || character.codePointAt(0) === 127)
  const validLimit = status !== null && Number.isSafeInteger(parsedLimit) && parsedLimit >= status.baselineLimit && parsedLimit <= status.maxLimit
  const validDuration = status !== null && Number.isSafeInteger(parsedDuration) && parsedDuration >= 1 && parsedDuration <= status.maxDurationMinutes

  const submit = async (reset: boolean) => {
    if (!status || !validReason || (!reset && (!validLimit || !validDuration))) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const next = reset
        ? await platformRateLimitRecoveryApi.reset(status.revision, normalizedReason)
        : await platformRateLimitRecoveryApi.update(parsedLimit, parsedDuration, status.revision, normalizedReason)
      setStatus(next)
      setLimit(String(next.overrideLimit ?? next.baselineLimit))
      setReason("")
      setNotice(reset ? "The standard API limit is restored." : "The temporary API limit is active.")
    } catch (requestError) {
      if (errorStatus(requestError) === 401) onSessionExpired()
      else setError(errorMessage(requestError))
    } finally {
      setBusy(false)
    }
  }

  return <div className="mx-auto grid max-w-3xl gap-5 px-4 py-6 sm:px-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Button variant="outline" className="h-11" onClick={onBack}><ArrowLeft data-icon="inline-start" /> Back to Platform</Button>
      <Button variant="outline" className="h-11" onClick={() => void load()} disabled={loading || busy}><RefreshCw data-icon="inline-start" /> Refresh policy</Button>
    </div>
    <div><p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Platform recovery</p><h1 className="mt-1 text-3xl font-semibold">API rate limit</h1><p className="mt-2 text-muted-foreground">Temporarily raise the shared API request limit while investigating a rate limit. The change expires automatically.</p></div>
    {error ? <Alert variant="destructive" role="alert"><AlertTriangle /><AlertTitle>Could not load or change the limit</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
    {notice ? <output className="block"><Alert><ShieldCheck /><AlertTitle>Policy updated</AlertTitle><AlertDescription>{notice}</AlertDescription></Alert></output> : null}
    {loading ? <output className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" /> Loading current policy…</output> : null}
    {status ? <>
      <Card><CardHeader><CardTitle>Current policy</CardTitle><CardDescription>Requests across Customer, Vendor, and Platform use this shared 15 minute window. Sign-in, verification, booking, and queue actions can also have separate limits.</CardDescription></CardHeader><CardContent><dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">Effective limit</dt><dd className="font-semibold">{status.effectiveLimit.toLocaleString()} requests / {status.windowMinutes} min</dd></div>
        <div><dt className="text-muted-foreground">Standard limit</dt><dd>{status.baselineLimit.toLocaleString()} requests / {status.windowMinutes} min</dd></div>
        <div><dt className="text-muted-foreground">Temporary override</dt><dd>{status.overrideLimit === null ? "None" : status.overrideLimit.toLocaleString()}</dd></div>
        <div><dt className="text-muted-foreground">Expires</dt><dd>{status.expiresAt ? new Date(status.expiresAt).toLocaleString() : "Standard policy active"}</dd></div>
        <div><dt className="text-muted-foreground">Revision</dt><dd>{status.revision}</dd></div>
        <div><dt className="text-muted-foreground">Last reason</dt><dd className="break-words">{status.reason || "No previous change"}</dd></div>
      </dl></CardContent></Card>
      <Card><CardHeader><CardTitle>Temporary increase</CardTitle><CardDescription>Allowed range: {status.baselineLimit.toLocaleString()}–{status.maxLimit.toLocaleString()} requests per {status.windowMinutes} minutes, for at most {status.maxDurationMinutes} minutes. This does not change endpoint-specific safeguards.</CardDescription></CardHeader><CardContent className="grid gap-4">
        <div className="grid gap-2"><label htmlFor="aggregate-limit" className="text-sm font-medium">Requests per {status.windowMinutes} minutes</label><Input id="aggregate-limit" type="number" min={status.baselineLimit} max={status.maxLimit} step="1" value={limit} onChange={event => setLimit(event.target.value)} disabled={busy} /></div>
        <div className="grid gap-2"><label htmlFor="aggregate-duration" className="text-sm font-medium">Duration in minutes</label><Input id="aggregate-duration" type="number" min="1" max={status.maxDurationMinutes} step="1" value={duration} onChange={event => setDuration(event.target.value)} disabled={busy} /></div>
        <div className="grid gap-2"><label htmlFor="aggregate-reason" className="text-sm font-medium">Audit reason for either action</label><Textarea id="aggregate-reason" value={reason} onChange={event => setReason(event.target.value)} minLength={8} maxLength={500} placeholder="Explain why this temporary change is needed" disabled={busy} /><p className="text-xs text-muted-foreground">8–500 characters. Every change and reset is audited.</p></div>
        <div className="flex flex-col gap-2 sm:flex-row"><Button className="h-11" disabled={busy || !validReason || !validLimit || !validDuration} onClick={() => void submit(false)}>{busy ? "Saving…" : "Apply temporary limit"}</Button><Button variant="outline" className="h-11" disabled={busy || !validReason || status.overrideLimit === null} onClick={() => void submit(true)}>Restore standard limit</Button></div>
      </CardContent></Card>
    </> : null}
  </div>
}
