import { useState } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { platformApi } from "@/lib/platform-api"
import type { AnnualDiscountChange, AnnualDiscountPreview, PlatformAnnualPricing } from "@/lib/platform-contracts"

function parseDiscount(input: string) {
  if (!input.trim()) return null
  const [whole, fraction = ""] = input.trim().split(".")
  if (!/^\d{1,2}(?:\.\d{0,2})?$/.test(input.trim())) return undefined
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"))
}

function formatAmount(cents: number, currency: string) {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency }).format(cents / 100)
}

function formatDiscount(basisPoints: number | null) {
  return basisPoints === null ? "Standard annual price" : `${basisPoints / 100}% discount`
}

function priceChangeText(amount: number, current: number, currency: string) {
  const difference = amount - current
  if (difference === 0) return "The annual price stays the same."
  return difference > 0 ? `Annual price increases by ${formatAmount(difference, currency)}.`
    : `Annual price decreases by ${formatAmount(Math.abs(difference), currency)}.`
}

export function AnnualDiscountCard({ name, pricing, canPublish, onPublished }: Readonly<{
  name: string
  pricing: PlatformAnnualPricing
  canPublish: boolean
  onPublished: (pricing: PlatformAnnualPricing) => void
}>) {
  const [input, setInput] = useState(pricing.discountBasisPoints === null ? "" : String(pricing.discountBasisPoints / 100))
  const [reason, setReason] = useState("")
  const [pending, setPending] = useState<{ change: AnnualDiscountChange; preview: AnnualDiscountPreview } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const basisPoints = parseDiscount(input)
  const monthlyTotal = pricing.monthlyAmountCents * 12
  const estimate = basisPoints == null ? pricing.standardAnnualAmountCents : Math.round(monthlyTotal * (10_000 - basisPoints) / 10_000)
  let inputError = ""
  if (basisPoints === undefined) {
    inputError = "Enter a percentage from 0 to 99.99, with up to two decimal places."
  } else if (estimate < 100) {
    inputError = "The annual amount must be at least PHP 1.00."
  }
  const disabled = busy || !canPublish || !pricing.checkoutEnabled
  const hasChange = basisPoints !== undefined && pricing.discountBasisPoints !== basisPoints
  const format = (amount: number) => formatAmount(amount, pricing.currency)

  async function requestPreview() {
    if (disabled || pending || !hasChange || basisPoints === undefined || inputError || reason.trim().length < 8) return
    setBusy(true)
    setError("")
    const change = { discountBasisPoints: basisPoints, expectedPolicyRevision: pricing.policyRevision }
    try {
      const preview = await platformApi.previewAnnualDiscount(pricing.planSlug, change, reason.trim())
      setPending({ change, preview })
    } catch (error) {
      setError(error instanceof Error ? error.message : "Annual pricing could not be reviewed.")
    } finally {
      setBusy(false)
    }
  }

  async function publish() {
    if (disabled || !pending) return
    setBusy(true)
    setError("")
    try {
      const published = await platformApi.publishAnnualDiscount(pricing.planSlug, pending.change, reason.trim(), pending.preview)
      onPublished(published)
    } catch (error) {
      setError(error instanceof Error ? error.message : "Annual pricing could not be published.")
      setPending(null)
    } finally {
      setBusy(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle>Annual billing discount</CardTitle>
      <CardDescription>Change the price for future annual checkouts and renewals.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div><dt className="text-muted-foreground">12 monthly payments</dt><dd className="font-medium">{format(monthlyTotal)}</dd></div>
        <div><dt className="text-muted-foreground">Published annual price</dt><dd className="font-medium">{format(pricing.annualAmountCents)}</dd></div>
        <div><dt className="text-muted-foreground">Estimated annual price</dt><dd className="font-medium" aria-live="polite">{inputError ? "—" : format(estimate)}</dd></div>
      </dl>
      {!inputError && hasChange ? <p aria-live="polite" className="text-sm font-medium">
        {priceChangeText(estimate, pricing.annualAmountCents, pricing.currency)}
      </p> : null}
      {!pricing.checkoutEnabled ? <p className="text-sm text-muted-foreground">Enable self-serve checkout before updating annual pricing.</p> : null}
      <div className="space-y-2">
        <Label htmlFor="annual-discount">Annual discount (%)</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input id="annual-discount" className="min-h-11 sm:max-w-40" inputMode="decimal" value={input}
            placeholder="Standard price" maxLength={5} disabled={disabled} aria-invalid={Boolean(inputError)}
            aria-describedby="annual-discount-help" onChange={(event) => setInput(event.target.value)} />
          <Button className="min-h-11" variant="outline" disabled={disabled || !input} onClick={() => setInput("")}>Use standard price</Button>
        </div>
        <p id="annual-discount-help" className={inputError ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
          {inputError || `0% costs the same as 12 monthly payments. The standard annual price is ${format(pricing.standardAnnualAmountCents)}.`}
        </p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="flex-1 space-y-2">
          <Label htmlFor="annual-discount-reason">Discount audit reason</Label>
          <Textarea id="annual-discount-reason" disabled={disabled} value={reason} maxLength={500}
            onChange={(event) => setReason(event.target.value)} />
        </div>
        <div className="flex items-end"><Button className="min-h-11 w-full sm:w-auto" variant="outline"
          disabled={disabled || !hasChange || Boolean(inputError) || reason.trim().length < 8}
          onClick={() => void requestPreview()}>Review annual pricing</Button></div>
      </div>
      {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
    </CardContent>
    <Dialog open={Boolean(pending)} onOpenChange={(open) => { if (!open && !busy) setPending(null) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Review annual pricing for {name}</DialogTitle>
          <DialogDescription>Already-issued checkouts and paid terms keep their original price.</DialogDescription>
        </DialogHeader>
        {pending ? <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-muted-foreground">Current price</dt><dd className="font-medium">{format(pending.preview.before.annualAmountCents)}</dd><dd>{formatDiscount(pending.preview.before.discountBasisPoints)}</dd></div>
          <div><dt className="text-muted-foreground">New price</dt><dd className="font-medium">{format(pending.preview.after.annualAmountCents)}</dd><dd>{formatDiscount(pending.preview.after.discountBasisPoints)}</dd></div>
        </dl> : null}
        {pending ? <div className="space-y-2 text-sm">
          <p className="font-medium">{priceChangeText(pending.preview.after.annualAmountCents, pending.preview.before.annualAmountCents, pricing.currency)}</p>
          <p className="text-muted-foreground">Audit reason: {reason.trim()}</p>
        </div> : null}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setPending(null)}>Cancel</Button>
          <Button disabled={disabled} onClick={() => void publish()}>Publish annual pricing</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </Card>
}
