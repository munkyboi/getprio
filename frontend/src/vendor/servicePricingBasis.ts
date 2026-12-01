import type { VendorServicePricingBasis } from "@shared";

export const FLAT_SERVICE_PRICE: VendorServicePricingBasis = "flat_per_booking";
export const RESOURCE_DURATION_PRICE: VendorServicePricingBasis = "per_selected_resource_duration_unit";

export function isVendorServicePricingBasis(value: unknown): value is VendorServicePricingBasis {
  return value === FLAT_SERVICE_PRICE || value === RESOURCE_DURATION_PRICE;
}

export function savedServicePricingBasis(value: unknown): VendorServicePricingBasis | undefined {
  // A service from before the pricing-basis field is flat by default. An unknown
  // value must be chosen explicitly so an edit cannot silently rewrite it.
  if (value === undefined) return FLAT_SERVICE_PRICE;
  return isVendorServicePricingBasis(value) ? value : undefined;
}

export function servicePriceFieldLabel(
  basis: VendorServicePricingBasis | undefined,
  durationMinutes: number,
  allowBookingQuantity: boolean,
): string {
  if (basis === RESOURCE_DURATION_PRICE) {
    return `Base price per selected resource per ${durationMinutes} minutes (PHP)`;
  }
  return allowBookingQuantity ? "Price per unit (PHP)" : "Service price (PHP)";
}

export function servicePricingBasisDescription(basis: VendorServicePricingBasis | undefined, durationMinutes: number): string {
  if (basis === RESOURCE_DURATION_PRICE) {
    return `For resource bookings, multiply the effective location price by each selected resource's quantity and number of ${durationMinutes}-minute blocks. Two resources for one block each cost twice the rate. Existing bookings keep their saved amount.`;
  }
  if (basis === FLAT_SERVICE_PRICE) {
    return "For resource bookings, charge the effective location service price once, regardless of selected resources or duration counts. Ordinary bookings keep their own quantity pricing. Existing bookings keep their saved amount.";
  }
  return "The saved price rule is unavailable. Choose a rule before saving this service.";
}
