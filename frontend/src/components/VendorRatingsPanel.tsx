import { useEffect, useState } from "react";
import { IconStarFilled } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OperationAlert, OperationEmpty, OperationInput, OperationPanel, OperationSelect } from "../vendor/OperationsUi";
import { Badge } from "../vendor/components/ui/badge";
import { Button } from "../vendor/components/ui/button";
import { Switch } from "../vendor/components/ui/switch";
import { apiRequest } from "../api/client";

type Review = {
  id: string;
  stars: number;
  comment: string | null;
  created_at: string;
  public_visible: boolean;
  moderation_status: string;
  reviewer_display_name?: string | null;
};

const starOptions = [
  { value: "all", label: "All stars" },
  ...[5, 4, 3, 2, 1].map(stars => ({ value: String(stars), label: stars === 1 ? "1 star" : `${stars} stars` })),
];
const visibilityOptions = [
  { value: "all", label: "All visibility" },
  { value: "public", label: "Public" },
  { value: "hidden", label: "Hidden" },
  { value: "moderated", label: "Moderated" },
];
const sortOptions = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
];

function reviewVisibility(review: Review) {
  if (review.moderation_status === "active") return review.public_visible ? "Public" : "Hidden";
  if (review.moderation_status === "disputed") return "Disputed";
  if (review.moderation_status === "hidden" || review.moderation_status === "removed") return "Hidden by moderation";
  return "Moderated";
}

export function VendorRatingSummary({ token, tenantSlug }: { token: string; tenantSlug: string }) {
  const query = useQuery({
    queryKey: ["vendor-ratings-summary", tenantSlug, token],
    queryFn: ({ signal }) => apiRequest<{ rating: { average: number; count: number } }>(
      `/vendor/tenant/${encodeURIComponent(tenantSlug)}/ratings/summary`, { token, signal },
    ),
  });
  const rating = query.data?.rating;
  const available = rating && Number.isFinite(rating.average) && Number.isSafeInteger(rating.count) && rating.count >= 0;
  return (
    <div className="vendor-rating-summary" role="status" aria-label="Overall rating">
      {query.isPending ? <p className="vendor-rating-summary-caption">Loading overall rating…</p>
        : query.isError || !available ? <p className="vendor-rating-summary-caption">Overall rating unavailable</p>
        : rating.count === 0 ? <p className="vendor-rating-summary-caption">Not yet rated</p>
        : <>
          <p className="vendor-rating-summary-value">
            <IconStarFilled aria-hidden="true" />
            <span>{rating.average.toFixed(1)}<span className="v:sr-only"> out of 5 stars</span></span>
          </p>
          <p className="vendor-rating-summary-caption">{rating.count === 1 ? "1 rating" : `${rating.count} ratings`}</p>
        </>}
    </div>
  );
}

export function VendorRatingsPanel({ token, tenantSlug }: { token: string; tenantSlug: string }) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState({ page: 1, q: "", stars: "all", visibility: "all", sort: "newest" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const client = useQueryClient();
  const { page, q, stars, visibility, sort } = filters;
  const scopeKey = ["vendor-ratings", tenantSlug, token];
  const path = `/vendor/tenant/${encodeURIComponent(tenantSlug)}/ratings`;
  const query = useQuery({
    queryKey: [...scopeKey, filters],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ page: String(page), pageSize: "12" });
      if (q) params.set("q", q);
      if (stars !== "all") params.set("stars", stars);
      if (visibility !== "all") params.set("visibility", visibility);
      if (sort !== "newest") params.set("sort", sort);
      return apiRequest<{ reviews: Review[]; hasMore: boolean }>(`${path}?${params}`, { token, signal });
    },
  });

  useEffect(() => {
    const value = search.trim();
    if (value === q) return;
    const timer = window.setTimeout(() => setFilters(current => ({ ...current, q: value, page: 1 })), 250);
    return () => window.clearTimeout(timer);
  }, [search, q]);

  useEffect(() => {
    if (page > 1 && query.isSuccess && query.data.reviews.length === 0) {
      setFilters(current => ({ ...current, page: 1 }));
    }
  }, [page, query.isSuccess, query.data]);

  function changeFilter(field: "stars" | "visibility" | "sort", value: string | null) {
    if (!value) return;
    setFilters(current => ({ ...current, [field]: value, q: search.trim(), page: 1 }));
  }

  async function toggle(review: Review) {
    if (busy !== null || review.moderation_status !== "active") return;
    setBusy(review.id);
    setError("");
    try {
      await apiRequest(`${path}/${encodeURIComponent(review.id)}`, { token, method: "PATCH", body: { visible: !review.public_visible } });
      await client.invalidateQueries({ queryKey: scopeKey });
    } catch (next) {
      setError(next instanceof Error ? next.message : "Could not update review visibility.");
    } finally {
      setBusy(null);
    }
  }

  const filtered = Boolean(q || stars !== "all" || visibility !== "all");
  return (
    <div className="queue-stack vendor-ratings">
      <p className="ops-muted">Choose which reviews appear on your public vendor page. Your overall rating includes all active ratings.</p>
      <div className="vendor-ratings-filters" role="group" aria-label="Review filters">
        <OperationInput
          label="Search reviews"
          type="search"
          maxLength={120}
          placeholder="Reviewer or comment"
          value={search}
          onChange={event => setSearch(event.currentTarget.value)}
        />
        <OperationSelect label="Stars" data={starOptions} value={stars} onChange={value => changeFilter("stars", value)} />
        <OperationSelect label="Visibility" data={visibilityOptions} value={visibility} onChange={value => changeFilter("visibility", value)} />
        <OperationSelect label="Sort" data={sortOptions} value={sort} onChange={value => changeFilter("sort", value)} />
      </div>
      {error && <OperationAlert color="red">{error}</OperationAlert>}
      {query.isPending && <p role="status">Loading reviews…</p>}
      {query.isError && (
        <OperationAlert color="red">Could not load reviews. <Button variant="ghost" onClick={() => void query.refetch()}>Try again</Button></OperationAlert>
      )}
      {query.isSuccess && query.data.reviews.length > 0 && (
        <>
          <div className="vendor-ratings-grid">
            {query.data.reviews.map(review => {
              const reviewerName = review.reviewer_display_name?.trim() || "Reviewer unavailable";
              const active = review.moderation_status === "active";
              return (
                <OperationPanel key={review.id} className="vendor-rating-card">
                  <div className="vendor-rating-content queue-stack">
                    <div className="vendor-rating-heading">
                      <strong className="vendor-rating-reviewer">{reviewerName}</strong>
                      <time className="ops-muted v:text-sm" dateTime={review.created_at}>
                        {new Date(review.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                      </time>
                    </div>
                    <span role="img" aria-label={`${review.stars} out of 5 stars`} className="vendor-rating-stars v:text-amber-500">
                      {"★".repeat(review.stars)}{"☆".repeat(5 - review.stars)}
                    </span>
                    <p className="rating-comment">{review.comment || "No comment"}</p>
                    <div className="vendor-rating-actions">
                      <Badge variant="outline">{reviewVisibility(review)}</Badge>
                      <label className="v:flex v:items-center v:gap-2">
                        <Switch checked={active && review.public_visible} disabled={busy !== null || !active} onCheckedChange={() => void toggle(review)} />
                        Show publicly
                      </label>
                    </div>
                  </div>
                </OperationPanel>
              );
            })}
          </div>
          <nav className="ops-row ops-between" aria-label="Review pages">
            <Button variant="outline" disabled={page === 1 || busy !== null} onClick={() => setFilters(current => ({ ...current, page: current.page - 1 }))}>Previous</Button>
            <span>Page {page}</span>
            <Button variant="outline" disabled={!query.data.hasMore || busy !== null} onClick={() => setFilters(current => ({ ...current, page: current.page + 1 }))}>Next</Button>
          </nav>
        </>
      )}
      {query.isSuccess && !query.data.reviews.length && page === 1 && (
        <OperationEmpty title={filtered ? "No matching reviews" : "No reviews yet"} text={filtered ? "Try a different search or change the filters." : "New ratings appear here."} />
      )}
    </div>
  );
}
