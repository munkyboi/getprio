import { VendorCategoryFilter } from "../components/vendor/VendorCategoryFilter";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/shadcn/input-group";
import { FieldLabel } from "../components/shadcn/field";
import { useQuery } from "@tanstack/react-query";
import type { VendorRatings } from "../components/vendor/useVendorDetails";
import { CustomerPage } from "../components/account/CustomerPage";
import { RefreshCw, Star } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  CircleAlert as IconAlertCircle,
  ChevronRight as IconChevronRight,
  MapPin as IconMapPin,
  Search as IconSearch,
} from "lucide-react";
import type { PublicVendorListResponse, PublicVendorProfile } from "@shared";
import { apiRequest } from "../../api/client";
import { getErrorMessage } from "../../utils/errors";
import { getVendorLogoBackgroundColor, resolveCustomerBusinessMedia } from "../../utils/vendorTheme";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Skeleton,
} from "../components/ui";

export function normalizeVendorCategories(values: string[]) {
  const categories = new Map<string, string>();
  for (const value of values) {
    const label = value.trim();
    if (label && label !== "All" && !categories.has(label.toLowerCase())) categories.set(label.toLowerCase(), label);
  }
  return [...categories.values()];
}

export function buildVendorFilterParams(current: URLSearchParams, search: string, categories: string[]) {
  const params = new URLSearchParams(current);
  const normalizedSearch = search.trim();
  if (normalizedSearch) params.set("search", normalizedSearch);
  else params.delete("search");
  params.delete("category");
  for (const category of normalizeVendorCategories(categories)) params.append("category", category);
  return params;
}

export function filterVendorProfiles(vendors: PublicVendorProfile[], categories: string[]) {
  if (!categories.length) return vendors;
  const selected = new Set(categories.map((value) => value.toLocaleLowerCase()));
  return vendors.filter((vendor) => selected.has(vendor.category.trim().toLocaleLowerCase()));
}

function VendorCard({ vendor }: { vendor: PublicVendorProfile }) {
  const ratings = useQuery({
    queryKey: ["customer-directory-rating", vendor.slug],
    queryFn: ({ signal }) =>
      apiRequest<VendorRatings>(
        `/public/vendors/${encodeURIComponent(vendor.slug)}/ratings?page=1&pageSize=1`,
        { signal },
      ),
    staleTime: 60000,
  });
  const media = resolveCustomerBusinessMedia(
    vendor.publicBoardTheme?.theme,
    vendor.businessProfileTheme?.theme,
  );
  const cover = media?.backgroundImageUrl || "";
  const logo = media?.logoUrl || vendor.imageUrl || "/logo.svg";
  const [failedCover, setFailedCover] = useState("");
  const [failedLogo, setFailedLogo] = useState("");
  const location = [
    vendor.location.name,
    vendor.location.city,
    vendor.location.province,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Card className="customer-directory-card">
        <div className="customer-directory-cover">
          {cover && failedCover !== cover ? (
            <img
              src={cover}
              style={{ objectFit: media?.backgroundImageFit }}
              alt=""
              loading="lazy"
              onError={() => setFailedCover(cover)}
            />
          ) : (
            <img
              className="customer-default-cover"
              src="/illustrations/generated/hero-queue-scene-transparent.png"
              alt=""
              loading="lazy"
            />
          )}
        </div>
        <CardHeader>
          <div className="customer-directory-identity">
            <Avatar style={logo === media?.logoUrl && failedLogo !== logo ? { backgroundColor: getVendorLogoBackgroundColor(media) } : undefined}>
              <AvatarImage
                src={logo}
                alt=""
                data-default-image={logo === "/logo.svg" || undefined}
                onError={() => setFailedLogo(logo)}
              />
              <AvatarFallback>
                <img src="/logo.svg" alt="" />
              </AvatarFallback>
            </Avatar>
            <div>
              <CardTitle>{vendor.name}</CardTitle>
              <CardDescription>{vendor.category}</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <p className="customer-directory-location">
            <IconMapPin aria-hidden="true" />
            {location || vendor.location.country}
          </p>
          <p>
            {vendor.locations.length}{" "}
            {vendor.locations.length === 1 ? "location" : "locations"}
          </p>
          <p className="customer-directory-rating">
            <Star aria-hidden="true" />
            {ratings.data?.rating
              ? ratings.data.rating.count > 0
                ? `${ratings.data.rating.average.toFixed(1)} · ${ratings.data.rating.count} reviews`
                : "No reviews yet"
              : ratings.isPending
                ? "Loading rating…"
                : "Rating unavailable"}
          </p>
        </CardContent>
        <CardFooter>
          <span>View vendor</span>
          <IconChevronRight aria-hidden="true" />
        </CardFooter>
      <Button nativeButton={false} variant="ghost" className="customer-directory-card-hit" aria-label={`View ${vendor.name}`} render={<Link to={`/vendors/${encodeURIComponent(vendor.slug)}`} />} />
    </Card>
  );
}
export default function CustomerExplorePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get("search") || "";
  const categoryKey = JSON.stringify(normalizeVendorCategories(searchParams.getAll("category")));
  const categories: string[] = useMemo(() => JSON.parse(categoryKey), [categoryKey]);
  const joinIntent = searchParams.get("intent") === "join";
  const [search, setSearch] = useState(query);
  const [vendors, setVendors] = useState<PublicVendorProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [knownCategories, setKnownCategories] = useState<string[]>([]);
  const catalog = useQuery({
    queryKey: ["public-business-categories"],
    queryFn: ({ signal }) => apiRequest<{ items: { name: string }[] }>("/public/business-categories", { signal }),
    staleTime: 300000,
  });
  useEffect(() => {
    setSearch(query);
  }, [query]);
  useEffect(() => {
    const normalized = search.trim();
    if (normalized === query) return;
    const timer = window.setTimeout(() => {
      const params = buildVendorFilterParams(searchParams, normalized, categories);
      setSearchParams(params, { replace: true });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [query, search, searchParams, setSearchParams, categories]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setVendors([]);
    const requestParams = buildVendorFilterParams(new URLSearchParams(), query, categories);
    const requestQuery = requestParams.toString();
    apiRequest<PublicVendorListResponse>(
      `/public/vendors${requestQuery ? "?" + requestQuery : ""}`,
      { signal: controller.signal },
    )
      .then((data) => {
        if (!Array.isArray(data.vendors))
          throw new Error(
            "The vendor list could not be read. Please try again.",
          );
        if (!controller.signal.aborted) {
          setVendors(data.vendors);
          setKnownCategories((previous) => [...new Set([...previous, ...data.vendors.map((vendor) => vendor.category).filter(Boolean)])]);
        }
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(getErrorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, retry, categories]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = buildVendorFilterParams(searchParams, search, categories);
    setSearchParams(params);
  }
  function selectCategories(values: string[]) {
    setSearchParams(buildVendorFilterParams(searchParams, search, values));
  }
  const catalogItems = Array.isArray(catalog.data?.items) ? catalog.data.items : [];
  const categoryOptions = new Map<string, string>();
  for (const name of [...categories, ...catalogItems.map((item) => item.name), ...knownCategories]) {
    const label = typeof name === "string" ? name.trim() : "";
    if (label && !categoryOptions.has(label.toLowerCase())) categoryOptions.set(label.toLowerCase(), label);
  }
  const availableCategories = [...categoryOptions.values()].sort((a, b) => a.localeCompare(b));

  return (
    <CustomerPage
      title={joinIntent ? "Join a queue" : "Explore vendors"}
      subtitle={
        joinIntent
          ? "Choose a vendor, then select a location to join its queue."
          : "Find a business and plan your visit."
      }
    >
      <form className="customer-search-form" onSubmit={submit}>
        <FieldLabel className="customer-sr-only" htmlFor="customer-vendor-search">
          Search vendors
        </FieldLabel>
        <div className="customer-search-controls">
          <InputGroup className="customer-search-input">
            <InputGroupAddon><IconSearch aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput
              id="customer-vendor-search"
              type="search"
              placeholder="Search vendors"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </InputGroup>
          <Button className="customer-sr-only" type="submit">
            Search
          </Button>
        </div>
      </form>
      <div className="customer-explore-filterbar">
        <VendorCategoryFilter options={availableCategories} value={categories} onChange={selectCategories} />
        {catalog.isError ? <output>Some categories could not be loaded. <Button variant="link" onClick={() => void catalog.refetch()}>Retry categories</Button></output> : null}
      </div>
      <div className="customer-directory-status">
        <Badge variant="outline">Vendor directory</Badge>
        <Button
          variant="ghost"
          aria-label="Refresh vendors"
          onClick={() => setRetry((v) => v + 1)}
        >
          <RefreshCw />
          Refresh vendors
        </Button>
      </div>
      {error ? (
        <Alert>
          <IconAlertCircle aria-hidden="true" />
          <div>
            <AlertTitle>We couldn’t load vendors</AlertTitle>
            <AlertDescription>
              <p>{error}</p>
              <Button
                variant="outline"
                onClick={() => setRetry((value) => value + 1)}
              >
                Try again
              </Button>
            </AlertDescription>
          </div>
        </Alert>
      ) : null}
      <p className="customer-directory-count customer-sr-only" role="status">
        {loading
          ? "Loading vendors…"
          : error
            ? "Vendors are temporarily unavailable."
            : `${vendors.length} ${vendors.length === 1 ? "vendor" : "vendors"} found`}
      </p>
      {loading ? (
        <div className="customer-directory-grid" aria-label="Loading vendors">
          {[0, 1, 2, 3].map((item) => (
            <Skeleton key={item} className="customer-directory-skeleton" />
          ))}
        </div>
      ) : error ? null : vendors.length ? (
        <div className="customer-directory-grid">
          {vendors.map((vendor) => (
              <VendorCard vendor={vendor} key={vendor.slug} />
            ))}
        </div>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>No vendors found</CardTitle>
            <CardDescription>
              Try another category, name or location, or check back later.
            </CardDescription>
          </CardHeader>
          {categories.length ? (
            <CardFooter>
              <Button variant="outline" onClick={() => selectCategories([])}>Clear categories</Button>
            </CardFooter>
          ) : null}
          {query ? (
            <CardFooter>
              <Button
                variant="outline"
                onClick={() => {
                  const params = new URLSearchParams(searchParams);
                  params.delete("search");
                  setSearchParams(params);
                }}
              >
                Clear search
              </Button>
            </CardFooter>
          ) : null}
        </Card>
      )}
    </CustomerPage>
  );
}
