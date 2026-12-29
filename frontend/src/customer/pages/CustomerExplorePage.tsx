import { VendorCategoryFilter } from "../components/vendor/VendorCategoryFilter";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/shadcn/input-group";
import { FieldLabel } from "../components/shadcn/field";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ScrollArea } from "../components/shadcn/scroll-area";
import type { VendorRatings } from "../components/vendor/useVendorDetails";
import { CustomerPage } from "../components/account/CustomerPage";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  CircleAlert as IconAlertCircle,
  ChevronRight as IconChevronRight,
  MapPin as IconMapPin,
  Search as IconSearch,
  RefreshCw,
  Star,
  Store,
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

const directoryPageSize = "12";

export function collectDirectoryVendors(pages: PublicVendorListResponse[]) {
  const bySlug = new Map<string, PublicVendorProfile>();
  for (const { vendors } of pages) {
    for (const vendor of vendors) {
      if (!bySlug.has(vendor.slug)) bySlug.set(vendor.slug, vendor);
    }
  }
  return [...bySlug.values()];
}

export function getDirectoryNextCursor(page: PublicVendorListResponse, previousCursors: (string | null)[]) {
  const cursor = page.nextCursor;
  return typeof cursor === "string" && cursor && !previousCursors.includes(cursor) ? cursor : undefined;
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
  const hasRating = (ratings.data?.rating?.count ?? 0) > 0;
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
          <p className="customer-directory-location">
            {vendor.locations.length > 1 ? <Store aria-hidden="true" /> : null}
            {vendor.locations.length}{" "}
            {vendor.locations.length === 1 ? "location" : "locations"}
          </p>
          <p className="customer-directory-rating">
            <Star aria-hidden="true" data-rated={hasRating || undefined} />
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
  const queryClient = useQueryClient();
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const requestQuery = buildVendorFilterParams(new URLSearchParams(), query, categories).toString();
  const directoryKey = ["customer-vendor-directory", requestQuery] as const;
  const directory = useInfiniteQuery({
    queryKey: directoryKey,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams(requestQuery);
      params.set("paginate", "1");
      params.set("limit", directoryPageSize);
      if (pageParam !== null) params.set("cursor", pageParam);
      const data = await apiRequest<PublicVendorListResponse>(`/public/vendors?${params}`, { signal });
      if (!Array.isArray(data?.vendors)) throw new Error("The vendor list could not be read. Please try again.");
      return data;
    },
    getNextPageParam: (lastPage, _pages, _lastPageParam, pageParams) => getDirectoryNextCursor(lastPage, pageParams),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  });
  const { data, fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError } = directory;
  const vendors = useMemo(() => collectDirectoryVendors(data?.pages ?? []), [data]);
  const loading = directory.isPending;
  const firstError = directory.isError && !data;
  const error = firstError ? getErrorMessage(directory.error) : "";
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
    scrollAreaRef.current?.querySelector('[data-slot="scroll-area-viewport"]')?.scrollTo(0, 0);
  }, [requestQuery]);
  useEffect(() => {
    if (!vendors.length) return;
    setKnownCategories((previous) => [...new Set([...previous, ...vendors.map((vendor) => vendor.category).filter(Boolean)])]);
  }, [vendors]);
  useEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector('[data-slot="scroll-area-viewport"]');
    const sentinel = sentinelRef.current;
    if (!viewport || !sentinel || !hasNextPage || isFetching || isFetchNextPageError || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) void fetchNextPage({ cancelRefetch: false });
    }, { root: viewport, rootMargin: "0px 0px 96px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [data, fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);

  function refreshVendors() {
    scrollAreaRef.current?.querySelector('[data-slot="scroll-area-viewport"]')?.scrollTo(0, 0);
    void queryClient.resetQueries({ queryKey: directoryKey, exact: true });
  }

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
          onClick={refreshVendors}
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
                onClick={refreshVendors}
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
            : isFetchingNextPage
              ? "Loading more vendors…"
              : `${vendors.length} ${vendors.length === 1 ? "vendor" : "vendors"} loaded`}
      </p>
      {loading || (!firstError && (vendors.length > 0 || hasNextPage)) ? (
        <div ref={scrollAreaRef}>
          <ScrollArea className="customer-directory-scroll" role="region" aria-label="Vendor results">
            <div className="customer-directory-scroll-content">
              <div className="customer-directory-grid" aria-busy={loading || isFetchingNextPage}>
                {vendors.map((vendor) => <VendorCard vendor={vendor} key={vendor.slug} />)}
                {loading || isFetchingNextPage ? [0, 1, 2].map((item) => (
                  <Skeleton key={item} className="customer-directory-skeleton" aria-hidden="true" />
                )) : null}
              </div>
              {hasNextPage ? (
                <div className="customer-directory-pagination" ref={sentinelRef}>
                  {isFetchNextPageError ? <p role="alert">{getErrorMessage(directory.error)}</p> : null}
                  <Button
                    variant="outline"
                    disabled={isFetching}
                    onClick={() => void fetchNextPage({ cancelRefetch: false })}
                  >
                    {isFetchingNextPage ? "Loading more vendors…" : isFetchNextPageError ? "Retry loading vendors" : "Load more vendors"}
                  </Button>
                </div>
              ) : null}
            </div>
          </ScrollArea>
        </div>
      ) : firstError ? null : (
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
