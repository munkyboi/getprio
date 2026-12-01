import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { VendorServicePricingBasis } from "@shared";
import { ApiError } from "../api/client";
import { confirmResourceBookingPrice, getResourceBookingPricePreview } from "../api/vendorDashboardCatalog";
import { canConfirmResourceBookingPrice, resourcePriceDraftMatchesPreview, resourcePriceRuleLabel } from "./servicePricingBasis";
import { Alert, AlertDescription, AlertTitle } from "./components/ui/alert";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./components/ui/card";

type Props = {
  token: string;
  tenantSlug: string;
  locationSlug: string;
  locationName: string;
  serviceSlug: string;
  draftPricingBasis?: VendorServicePricingBasis;
  draftEffectiveUnitCents: number;
  draftLocationActive: boolean;
  disabled?: boolean;
  onBusy?: (busy: boolean) => void;
};

function formattedPrice(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}

export function ResourceBookingPriceConfirmation({ token, tenantSlug, locationSlug, locationName, serviceSlug, draftPricingBasis, draftEffectiveUnitCents, draftLocationActive, disabled, onBusy }: Props) {
  const [actionError, setActionError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const query = useQuery({
    queryKey: ["vendor-resource-booking-price-preview", token, tenantSlug, locationSlug, serviceSlug],
    queryFn: ({ signal }) => getResourceBookingPricePreview(token, tenantSlug, locationSlug, serviceSlug, signal),
    refetchOnMount: "always" as const,
  });
  const preview = query.data;
  const draftMatches = preview ? resourcePriceDraftMatchesPreview(preview, {
    pricingBasis: draftPricingBasis,
    effectiveUnitCents: draftEffectiveUnitCents,
    locationActive: draftLocationActive,
  }) : false;
  const canConfirm = preview ? canConfirmResourceBookingPrice(preview, {
    pricingBasis: draftPricingBasis,
    effectiveUnitCents: draftEffectiveUnitCents,
    locationActive: draftLocationActive,
  }, query.isError) : false;

  async function confirm() {
    if (!preview || !canConfirm || submitting || disabled) return;
    setActionError("");
    setSubmitting(true);
    onBusy?.(true);
    try {
      const result = await confirmResourceBookingPrice(token, tenantSlug, locationSlug, serviceSlug, preview);
      const refreshed = await query.refetch();
      if (result.confirmationStatus !== "confirmed" || refreshed.data?.confirmationStatus !== "confirmed")
        setActionError("The price review did not complete. Reload and try again.");
    } catch (error) {
      const refreshed = await query.refetch();
      if (refreshed.data?.confirmationStatus !== "confirmed") {
        setActionError(error instanceof ApiError && error.status === 409
          ? "The saved price or duration changed. The current values have been reloaded; review them before confirming."
          : error instanceof Error ? error.message : "The price review could not be completed.");
      }
    } finally {
      setSubmitting(false);
      onBusy?.(false);
    }
  }

  return <Card data-resource-price-confirmation={locationSlug} className="v:w-full">
    <CardHeader className="v:flex v:flex-row v:flex-wrap v:items-center v:justify-between v:gap-2">
      <CardTitle className="v:text-base">Resource booking price at {locationName}</CardTitle>
      {preview && <Badge variant={preview.confirmationStatus === "confirmed" ? "success" : preview.confirmationStatus === "stale" ? "warning" : "secondary"}>
        {preview.confirmationStatus === "confirmed" ? "Price confirmed" : preview.confirmationStatus === "stale" ? "Review again" : "Review needed"}
      </Badge>}
    </CardHeader>
    <CardContent className="v:grid v:gap-3">
      {query.isPending && <p role="status">Loading the saved price and duration policy…</p>}
      {query.isError && <Alert variant="error"><AlertTitle>Price review unavailable</AlertTitle><AlertDescription>{query.error instanceof Error ? query.error.message : "Reload this review to try again."}</AlertDescription></Alert>}
      {preview && <>
        <dl className="v:grid v:gap-2 v:text-sm v:sm:grid-cols-2">
          <div><dt className="v:text-muted-foreground">Saved price rule</dt><dd>{resourcePriceRuleLabel(preview.pricingBasis)}</dd></div>
          <div><dt className="v:text-muted-foreground">Effective branch rate</dt><dd>{formattedPrice(preview.effectiveUnitCents, preview.currency)}</dd></div>
          <div><dt className="v:text-muted-foreground">Configured duration unit</dt><dd>{preview.durationMinutes ? `${preview.durationMinutes} minutes` : "Not configured"}</dd></div>
          <div><dt className="v:text-muted-foreground">Calculated resource booking price</dt><dd>{preview.pricingBasis === "per_selected_resource_duration_unit" ? "Rate × selected resource quantity × duration count" : "One rate for this booking"}</dd></div>
        </dl>
        {!preview.supported && <Alert variant="warning"><AlertTitle>Finish resource booking setup</AlertTitle><AlertDescription>The location needs an active resource assignment and duration policy before its price can be confirmed.</AlertDescription></Alert>}
        {!draftMatches && <Alert variant="warning"><AlertTitle>Save these changes first</AlertTitle><AlertDescription>This editor has a different price rule, rate, or location setting from the saved review. Save the service, then reopen this location to review its current price.</AlertDescription></Alert>}
        {preview.confirmationStatus === "stale" && <p className="v:text-sm v:text-muted-foreground">A saved price or duration changed since the last confirmation. Confirm the current values for future bookings.</p>}
        {preview.confirmationStatus === "confirmed" && <p className="v:text-sm v:text-muted-foreground">This price rule and rate were explicitly confirmed for this location. Existing bookings keep their saved amounts.</p>}
      </>}
      {actionError && <Alert variant="error"><AlertTitle>Could not confirm price</AlertTitle><AlertDescription>{actionError}</AlertDescription></Alert>}
      <div className="v:flex v:flex-wrap v:gap-2">
        <Button type="button" variant="outline" disabled={submitting || query.isFetching || disabled} onClick={() => { setActionError("");void query.refetch(); }}>Reload price</Button>
        {preview && <Button type="button" disabled={submitting || query.isFetching || disabled || !canConfirm} onClick={() => void confirm()}>
          {submitting ? "Confirming…" : preview.confirmationStatus === "stale" ? "Confirm updated price" : "Confirm price for this location"}
        </Button>}
      </div>
    </CardContent>
  </Card>;
}
