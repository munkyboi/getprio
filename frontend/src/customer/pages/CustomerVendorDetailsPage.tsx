import { Carousel, CarouselContent, CarouselItem, type CarouselApi } from "../components/shadcn/carousel";
import { Alert } from "../components/shadcn/alert";
import { Skeleton } from "../components/shadcn/skeleton";
import { useCustomerTheme } from "../CustomerTheme";
import { useEffect, useRef, useState } from "react";
import { VendorReviews } from "../components/vendor/VendorReviews";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import {
  Info,
  ArrowLeft as IconArrowLeft,
  ChevronRight as IconChevronRight,
  Clock as IconClock,
  Heart as IconHeart,
  Mail as IconMail,
  MapPin as IconMapPin,
  Phone as IconPhone,
  Star as IconStar,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { getVendorLogoBackgroundColor, resolveCustomerBusinessMedia } from "../../utils/vendorTheme";
import { getErrorMessage } from "../../utils/errors";
import {
  getQueueStateSummary,
  isQueueAcceptingJoins,
} from "../../utils/queueStatus";
import { Badge, Button, Card, CardHeader, CardTitle, CardDescription, CardFooter } from "../components/ui";
import { ResponsiveDrawer } from "../components/vendor/ResponsiveDrawer";
import { useVendorDetails } from "../components/vendor/useVendorDetails";
import RichCampaignDescription from "../../components/RichCampaignDescription";
import type { QueueSnapshot, StoreHourSummary } from "@shared";

export function getCustomerQueueCardMetrics(snapshot: Pick<QueueSnapshot, "location" | "stats" | "activeResourceService">) {
  const resourceQueue = snapshot.location?.queueType === "resource";
  const active = snapshot.activeResourceService;
  let inService = "Unavailable";
  if (active && Number.isSafeInteger(active.activeCount) && active.activeCount >= 0) {
    inService = active.activeCount === 0
      ? "None right now"
      : active.activeCount === 1
        ? active.requestLabel?.trim() || "1 service"
        : `${active.activeCount} services`;
  }
  return { resourceQueue, inService };
}

const defaultCover =
  "/illustrations/generated/hero-queue-scene-transparent.png";
const days = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
function currentLocationWeekday(timezone: string | undefined, now = new Date()) {
  if (!timezone) return null;
  try {
    const day = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: timezone }).format(now);
    const index = days.indexOf(day);
    return index === -1 ? null : index;
  } catch {
    // A missing or invalid legacy timezone cannot imply the browser's day.
    return null;
  }
}
function parseHourMinutes(value: string) {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}
function formatCustomerHourWindow(opensAt: string, closesAt: string) {
  const start = parseHourMinutes(opensAt);
  const end = parseHourMinutes(closesAt);
  if (start === null || end === null) return "Hours unavailable";
  if (start === end) return "Open 24 hours";
  const timeLabel = (minutes: number) => new Intl.DateTimeFormat("en-US", {
    hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC",
  }).format(new Date(Date.UTC(2020, 0, 1, 0, minutes)));
  return `${timeLabel(start)} - ${timeLabel(end)}${end < start ? " next day" : ""}`;
}
function formatCustomerHoursForDay(hours: StoreHourSummary[], weekday: number) {
  const windows = hours.filter((hour) => hour.weekday === weekday && !hour.isClosed);
  return windows.length
    ? windows.map((hour) => formatCustomerHourWindow(hour.opensAt, hour.closesAt))
    : ["Closed"];
}
function LoadError({
  title,
  error,
  retry,
}: {
  title: string;
  error: unknown;
  retry: () => void;
}) {
  return (
    <Alert className="customer-vendor-error" role="alert">
      <strong>{title}</strong>
      <p>{getErrorMessage(error)}</p>
      <Button variant="outline" onClick={retry}>
        Try again
      </Button>
    </Alert>
  );
}
function Stars({ value }: { value: number }) {
  return (
    <span
      className="customer-rating-stars"
      aria-label={`${value} out of 5 stars`}
    >
      {[1, 2, 3, 4, 5].map((star) => (
        <IconStar
          key={star}
          aria-hidden="true"
          data-filled={star <= Math.round(value)}
        />
      ))}
    </span>
  );
}
function VendorDetailsSkeleton() {
  return (
    <section className="customer-vendor-details customer-vendor-skeleton" aria-busy="true" aria-label="Loading vendor details">
      <output className="sr-only">Loading vendor details…</output>
      <div className="customer-vendor-back"><Skeleton className="customer-vendor-skeleton-back" aria-hidden="true" /></div>
      <div className="customer-vendor-hero">
        <Skeleton className="customer-vendor-skeleton-cover" aria-hidden="true" />
        <Skeleton className="customer-vendor-logo customer-vendor-skeleton-logo" aria-hidden="true" />
      </div>
      <div className="customer-vendor-content">
        <header className="customer-vendor-heading">
          <div className="customer-vendor-skeleton-heading"><Skeleton aria-hidden="true" /><Skeleton aria-hidden="true" /></div>
          <Skeleton className="customer-vendor-skeleton-contact" aria-hidden="true" />
        </header>
        <div className="customer-vendor-summary" aria-hidden="true">
          <div><Skeleton /><Skeleton /></div><div><Skeleton /><Skeleton /></div>
        </div>
        <section className="customer-vendor-skeleton-section" aria-hidden="true">
          <Skeleton className="customer-vendor-skeleton-title" /><Skeleton className="customer-vendor-skeleton-line" /><Skeleton className="customer-vendor-skeleton-line short" />
        </section>
        <section className="customer-vendor-skeleton-section" aria-hidden="true">
          <Skeleton className="customer-vendor-skeleton-title" /><Skeleton className="customer-vendor-skeleton-card" />
        </section>
        <section className="customer-vendor-skeleton-section" aria-hidden="true">
          <Skeleton className="customer-vendor-skeleton-title" /><Skeleton className="customer-vendor-skeleton-card" />
        </section>
        <section className="customer-vendor-skeleton-section" aria-hidden="true">
          <Skeleton className="customer-vendor-skeleton-title" /><Skeleton className="customer-vendor-skeleton-card" /><Skeleton className="customer-vendor-skeleton-card" />
        </section>
        <section className="customer-vendor-skeleton-section" aria-hidden="true">
          <Skeleton className="customer-vendor-skeleton-title" /><Skeleton className="customer-vendor-skeleton-card" />
        </section>
      </div>
      <footer className="customer-vendor-actions" aria-hidden="true"><Skeleton className="customer-vendor-skeleton-action" /></footer>
    </section>
  );
}
export function shouldShowVendorDetailsSkeleton(state: {
  hasSlug: boolean;
  profilePending: boolean;
  profileFetched: boolean;
  hasVendor: boolean;
  hasLocation: boolean;
  queueEnabled: boolean;
  bookingEnabled: boolean;
  queuePending: boolean;
  queueFetched: boolean;
  servicesPending: boolean;
  servicesFetched: boolean;
  ratingsPending: boolean;
  ratingsFetched: boolean;
  signedIn: boolean;
  favoritesPending: boolean;
  favoritesFetched: boolean;
}) {
  // A failed query can be pending again during retry; its first settled result
  // already gave this page an inline error, so keep that page mounted.
  if (state.hasSlug && state.profilePending && !state.profileFetched) return true;
  if (!state.hasVendor) return false;
  return (state.hasLocation && state.queueEnabled && state.queuePending && !state.queueFetched) ||
    (state.hasLocation && state.bookingEnabled && state.servicesPending && !state.servicesFetched) ||
    (state.ratingsPending && !state.ratingsFetched) ||
    (state.signedIn && state.favoritesPending && !state.favoritesFetched);
}
function restoreVendorJoinFocus(section: HTMLElement | null, activeElement: Element | null, body: HTMLElement | null) {
  if (!section) return false;
  // An explicit focus move while the initial context loads takes precedence.
  if (activeElement && activeElement !== body && activeElement !== section) return true;
  (section.querySelector<HTMLElement>("[data-join-queue-trigger]:not([disabled])") || section).focus();
  return true;
}
export default function CustomerVendorDetailsPage() {
  const { theme: mode } = useCustomerTheme();
  const fallbackCover =
    mode === "dark"
      ? "/illustrations/generated/hero-queue-scene-transparent.png"
      : defaultCover;
  const fallbackLogo = mode === "dark" ? "/logo-dark.svg" : "/logo.svg";
  const { tenantSlug = "", locationSlug = "" } = useParams();
  const route = useLocation();
  const vendorSectionRef = useRef<HTMLElement>(null);
  const restoredJoinFocus = useRef(false);
  const [params, setParams] = useSearchParams();
  const { token, user } = useAuth();
  const data = useVendorDetails(
    tenantSlug,
    params.get("location") || locationSlug,
    token || undefined,
    user?.id,
  );
  const { vendor, selected } = data;
  const currentWeekday = selected ? currentLocationWeekday(selected.timezone) : null;
  const initialContextPending = shouldShowVendorDetailsSkeleton({
    hasSlug: !!tenantSlug,
    profilePending: data.profile.isPending,
    profileFetched: data.profile.isFetched,
    hasVendor: !!vendor,
    hasLocation: !!selected,
    queueEnabled: !!vendor?.capabilities.queue,
    bookingEnabled: !!vendor?.capabilities.booking,
    queuePending: data.queue.isPending,
    queueFetched: data.queue.isFetched,
    servicesPending: data.services.isPending,
    servicesFetched: data.services.isFetched,
    ratingsPending: data.ratings.isPending,
    ratingsFetched: data.ratings.isFetched,
    signedIn: !!token,
    favoritesPending: data.favorites.isPending,
    favoritesFetched: data.favorites.isFetched,
  });
  useEffect(() => {
    if (vendor && !initialContextPending && !restoredJoinFocus.current && route.pathname.startsWith("/vendors/") && route.state?.restoreJoinFocus) {
      restoredJoinFocus.current = restoreVendorJoinFocus(vendorSectionRef.current, document.activeElement, document.body);
    }
  }, [vendor, initialContextPending, data.queue.data, route.pathname, route.state]);
  const [aboutExpanded, setAboutExpanded] = useState(false);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewApi, setReviewApi] = useState<CarouselApi>();
  useEffect(() => { if (!reviewApi) return; const update=()=>setReviewIndex(reviewApi.selectedScrollSnap()); reviewApi.on("select", update); update(); return () => {reviewApi.off("select",update);}; },[reviewApi]);
  const [failedCover, setFailedCover] = useState("");
  const [failedLogo, setFailedLogo] = useState("");
  if (initialContextPending) return <VendorDetailsSkeleton />;
  if (data.profile.error || !vendor)
    return (
      <>
        <Button variant="outline" render={<Link to="/vendors" />}>
          Back to vendors
        </Button>
        <LoadError
          title="We couldn’t load this vendor"
          error={data.profile.error || "Vendor not found."}
          retry={() => void data.profile.refetch()}
        />
      </>
    );
  const media = resolveCustomerBusinessMedia(
    vendor.publicBoardTheme?.theme,
    vendor.businessProfileTheme?.theme,
  );
  const cover = media?.backgroundImageUrl || fallbackCover;
  const logo = media?.logoUrl || vendor.imageUrl || fallbackLogo;
  const currentQueue = data.queue.data;
  const queueType = currentQueue?.location?.queueType || "simple";
  const simpleQueueAvailable = queueType === "simple";
  const queueSummary = currentQueue ? getQueueStateSummary(currentQueue) : null;
  const queueMetrics = currentQueue ? getCustomerQueueCardMetrics(currentQueue) : null;
  const bookingQuery = new URLSearchParams();
  if (selected) bookingQuery.set("location", selected.slug);
  const bookingPath = `/vendors/${encodeURIComponent(vendor.slug)}/book?${bookingQuery}`;
  return (
    <section className="customer-vendor-details" ref={vendorSectionRef} tabIndex={-1}>
      <div className="customer-vendor-back">
        <Button
          variant="outline"
          size="icon"
          aria-label="Back to vendors"
          render={<Link to="/vendors" />}
        >
          <IconArrowLeft />
        </Button>
      </div>
      <div className="customer-vendor-hero">
        <img
          className={
            cover === fallbackCover || failedCover === cover ? "is-default" : ""
          }
          src={failedCover === cover ? fallbackCover : cover}
          style={cover !== fallbackCover && failedCover !== cover ? { objectFit: media?.backgroundImageFit } : undefined}
          alt=""
          onError={() => setFailedCover(cover)}
        />
        <div className="customer-vendor-hero-tools">
          {token ? (
            <Button
              variant="outline"
              size="icon"
              aria-label={
                data.favorite ? "Remove from favorites" : "Add to favorites"
              }
              aria-pressed={data.favorite}
              disabled={
                data.favorites.isPending ||
                !!data.favorites.error ||
                data.favoriteChange.isPending
              }
              onClick={() => data.favoriteChange.mutate()}
            >
              <IconHeart fill={data.favorite ? "currentColor" : "none"} />
            </Button>
          ) : null}
          {data.ratings.data ? (
            <a href="#customer-vendor-reviews">
              <IconStar /> {data.ratings.data.rating.average.toFixed(1)}{" "}
              <span className="customer-vendor-rating-count">
                ({data.ratings.data.rating.count} reviews)
              </span>
            </a>
          ) : null}
        </div>
        <div className="customer-vendor-logo" data-logo-fit={logo === media?.logoUrl && failedLogo !== logo && media?.logoFit === "cover" ? "cover" : "contain"} style={logo === media?.logoUrl && failedLogo !== logo ? { backgroundColor: getVendorLogoBackgroundColor(media) } : undefined}>
          <img
            src={failedLogo === logo ? fallbackLogo : logo}
            alt={`${vendor.name} logo`}
            onError={() => setFailedLogo(logo)}
          />
        </div>
      </div>
      <div className="customer-vendor-content">
        <header className="customer-vendor-heading">
          <div>
            <h1>{vendor.name}</h1>
            <p>{vendor.category}</p>
          </div>
          <ResponsiveDrawer
            title="Contact vendor"
            triggerVariant="ghost"
            trigger={
              <>
                <IconMail />
                Contact vendor
              </>
            }
          >
            <p>
              {vendor.name}
              {selected ? ` · ${selected.name}` : ""}
            </p>
            {selected?.contactEmail ? (
              <p>
                <a href={`mailto:${selected.contactEmail}`}>
                  <IconMail /> {selected.contactEmail}
                </a>
              </p>
            ) : null}
            {selected?.contactPhone ? (
              <p>
                <a href={`tel:${selected.contactPhone}`}>
                  <IconPhone /> {selected.contactPhone}
                </a>
              </p>
            ) : null}
            {!selected?.contactEmail && !selected?.contactPhone ? (
              <p>
                This vendor hasn’t provided contact details for this location.
              </p>
            ) : null}
          </ResponsiveDrawer>
        </header>
        {data.favoriteChange.error ? (
          <LoadError
            title="Your favorite wasn’t updated"
            error={data.favoriteChange.error}
            retry={() => data.favoriteChange.mutate()}
          />
        ) : null}
        {data.favorites.error ? (
          <LoadError
            title="Saved vendors are unavailable"
            error={data.favorites.error}
            retry={() => void data.favorites.refetch()}
          />
        ) : null}
        <div className="customer-vendor-summary">
          <div>
            <strong>{vendor.locations.length}</strong>
            <span>Locations</span>
          </div>
          <div>
            <strong>
              {vendor.capabilities.queue ? "Queue available" : "Bookings"}
            </strong>
            <span>
              {vendor.capabilities.queue
                ? "Choose a location for current status"
                : "Check services and available times"}
            </span>
          </div>
        </div>
        <section className="customer-vendor-about-section">
          <h2>About</h2>
          {vendor.description ? (
            <div id="customer-vendor-about-content">
              <RichCampaignDescription
                className={aboutExpanded ? "customer-vendor-about" : "customer-vendor-about customer-vendor-about-clamped"}
                content={vendor.description}
              />
            </div>
          ) : (
            <p>This vendor hasn’t added an introduction yet.</p>
          )}
          {vendor.description && vendor.description.length > 160 ? (
            <Button
              type="button"
              variant="ghost"
              className="customer-vendor-about-toggle"
              aria-expanded={aboutExpanded}
              aria-controls="customer-vendor-about-content"
              onClick={() => setAboutExpanded((value) => !value)}
            >
              {aboutExpanded ? "Show less" : "Read more"}
            </Button>
          ) : null}
        </section>
        <section>
          <h2>Locations</h2>
          <div
            className="customer-vendor-locations"
            role="group"
            aria-label="Choose a location"
          >
            {vendor.locations.map((location) => (
              <Button variant="location"
                key={location.slug}
                className="customer-vendor-location"
                aria-pressed={selected?.slug === location.slug}
                onClick={() => {
                  const next = new URLSearchParams(params);
                  next.set("location", location.slug);
                  setParams(next, { preventScrollReset: true });
                }}
              >
                <span className="customer-location-icon">
                  <IconMapPin />
                </span>
                <span>
                  <strong>{location.name}</strong>
                  <span>
                    {[location.addressLine1, location.city, location.province]
                      .filter(Boolean)
                      .join(", ") || location.country}
                  </span>
                </span>
              </Button>
            ))}
          </div>
          {!selected ? (
            <p>No locations are available.</p>
          ) : (
            <div className="customer-vendor-hours">
              <ResponsiveDrawer
                title={`${selected.name} operating hours`}
                trigger={
                  <>
                    <IconClock />
                    Operating hours
                  </>
                }
              >
                <p>Times are shown as provided by this location.</p>
                {selected.hours.length ? (
                  days.map((day, index) => (
                    <div className="customer-hours-row" key={day} aria-current={index === currentWeekday ? "date" : undefined}>
                      <strong>{day}</strong>
                      <span className="customer-hours-windows">
                        {formatCustomerHoursForDay(selected.hours, index).map((window, windowIndex) => (
                          <span key={`${windowIndex}-${window}`}>{window}</span>
                        ))}
                      </span>
                      {index === currentWeekday ? <IconChevronRight className="customer-hours-chevron" aria-hidden="true" /> : null}
                    </div>
                  ))
                ) : (
                  <p>Operating hours haven’t been provided.</p>
                )}
              </ResponsiveDrawer>
            </div>
          )}
        </section>
        {vendor.capabilities.queue && selected ? (
          <section
            className="customer-vendor-queue"
            aria-label={`${selected.name} current queue`}
          >
            <h2>
              Current queue{" "}
              <Badge variant="outline">
                {data.queue.error
                  ? "Unavailable"
                  : queueSummary?.label || "Loading"}
              </Badge>
            </h2>
            {data.queue.isPending ? (
              <p role="status">Loading queue status…</p>
            ) : data.queue.error ? (
              <LoadError
                title="Queue status is unavailable"
                error={data.queue.error}
                retry={() => void data.queue.refetch()}
              />
            ) : currentQueue ? (
              <>
                <p>{queueMetrics?.resourceQueue && queueSummary?.label === "Open" ? "This location is accepting service requests." : queueSummary?.message}</p>
                <div className="customer-vendor-queue-stats">
                  <div>
                    <span>Waiting in line</span>
                    <strong>{currentQueue.stats.waitingCount ?? "—"}</strong>
                  </div>
                  {queueMetrics?.resourceQueue ? (
                    <div>
                      <span>In service now</span>
                      <strong>{queueMetrics.inService}</strong>
                    </div>
                  ) : (
                    <>
                      <div>
                        <span>Estimated wait</span>
                        <strong>
                          {Number.isFinite(currentQueue.stats.estimatedWaitMinutes)
                            ? `${currentQueue.stats.estimatedWaitMinutes} min`
                            : "—"}
                        </strong>
                      </div>
                      <div>
                        <span>Currently serving</span>
                        <strong>
                          {currentQueue.stats.currentTicketNumber || "—"}
                        </strong>
                      </div>
                    </>
                  )}
                </div>
              </>
            ) : (
              <p>Queue status is unavailable.</p>
            )}
            {data.liveInterrupted ? (
              <p role="status">Live updates interrupted. Reconnecting…</p>
            ) : null}
            <Button variant="outline" onClick={() => void data.queue.refetch()}>
              Refresh queue
            </Button>
          </section>
        ) : null}
        <section>
          <h2>Services</h2>
          {!vendor.capabilities.booking ? (
            <p>
              Online bookings aren’t available for this vendor. You can check
              the queue above.
            </p>
          ) : !selected ? (
            <p>Choose a location to view services.</p>
          ) : data.services.isPending ? (
            <p role="status">Loading services…</p>
          ) : data.services.error ? (
            <LoadError
              title="We couldn’t load services"
              error={data.services.error}
              retry={() => void data.services.refetch()}
            />
          ) : data.services.data?.length ? (
            <div className="customer-vendor-services">
              {data.services.data.map((service) => (
                <Card className="customer-vendor-service" key={service.slug}>
                  <div className="customer-service-image">
                    {service.imageUrl ? (
                      <ResponsiveDrawer
                        title={service.name}
                        trigger={
                          <img
                            src={service.imageUrl}
                            alt={`View ${service.name} image`}
                          />
                        }
                      >
                        <img
                          className="customer-service-expanded-image"
                          src={service.imageUrl}
                          alt={service.name}
                        />
                      </ResponsiveDrawer>
                    ) : (
                      <img src="/logo.svg" alt="" />
                    )}
                  </div>
                  <CardHeader>
                    <CardTitle>{service.name}</CardTitle>
                    <CardDescription>
                      {service.durationMinutes} min ·{" "}
                      <strong>
                        {service.priceDisplay || "Price confirmed by vendor"}
                      </strong>
                    </CardDescription>
                  </CardHeader>
                  <CardFooter><ResponsiveDrawer title={service.name} trigger={<Info aria-label={`About ${service.name}`} />} triggerVariant="ghost">
                    <p>
                      {service.description ||
                        "Ask the vendor for more information about this service."}
                    </p>
                  </ResponsiveDrawer></CardFooter>
                </Card>
              ))}
            </div>
          ) : (
            <p>No services are available for this location.</p>
          )}
        </section>
        <section id="customer-vendor-reviews">
          <h2>Reviews</h2>
          {data.ratings.isPending ? (
            <p role="status">Loading reviews…</p>
          ) : data.ratings.error ? (
            <LoadError
              title="Reviews are unavailable"
              error={data.ratings.error}
              retry={() => void data.ratings.refetch()}
            />
          ) : data.ratings.data ? (
            <>
              <p>
                <Stars value={data.ratings.data.rating.average} />{" "}
                {data.ratings.data.rating.average.toFixed(1)} ·{" "}
                {data.ratings.data.rating.count} ratings
              </p>
              {data.ratings.data.reviews.length ? (
                <Carousel className="customer-review-viewport" opts={{loop:false,align:"start"}} setApi={setReviewApi}><CarouselContent className="customer-review-track">{data.ratings.data.reviews.map((review) => (
                  <CarouselItem key={review.id}><Card className="native-review-card">
                    <div>
                      <time>{new Date(review.created_at).toLocaleDateString("en-PH", {month:"short",day:"numeric",year:"numeric"})}</time><Stars value={review.stars} />
                    </div>
                    <p>{review.comment || "No written review."}</p><p>— {review.customer_display_name}</p>
                    {review.vendor_reply ? (
                      <p>
                        <strong>Vendor reply:</strong> {review.vendor_reply}
                      </p>
                    ) : null}
                  </Card></CarouselItem>
                ))}</CarouselContent></Carousel>
              ) : (
                <p>No reviews yet.</p>
              )}
              <div className="review-dots" role="group" aria-label="Review slides">{data.ratings.data.reviews.map((review,index) => <Button variant="ghost" key={review.id} type="button" aria-label={`Review ${index+1}`} aria-current={index === reviewIndex ? "true" : undefined} onClick={() => reviewApi?.scrollTo(index)}><span /></Button>)}</div>
              <ResponsiveDrawer title="All reviews" trigger="View all reviews">
                <VendorReviews slug={vendor.slug} />
              </ResponsiveDrawer>
            </>
          ) : null}
        </section>
      </div>
      <footer className="customer-vendor-actions">
        {vendor.capabilities.booking && selected ? (
          <Button variant="outline" render={<Link to={bookingPath} />}>
            {queueType === "simple" ? "Book" : "Book services"}
          </Button>
        ) : null}
        {vendor.capabilities.queue &&
        selected &&
        currentQueue &&
        !data.queue.error &&
        simpleQueueAvailable &&
        isQueueAcceptingJoins(currentQueue) ? (
          <Button
            data-join-queue-trigger
            render={
              <Link
                to={`/join/${encodeURIComponent(vendor.slug)}/${encodeURIComponent(selected.slug)}`}
              />
            }
          >
            Join queue
          </Button>
        ) : queueType === "simple" ? (
          <Button disabled>Join queue</Button>
        ) : null}
      </footer>
    </section>
  );
}
