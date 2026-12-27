import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "../api/client";
import { Fragment, useRef, useState, type ReactNode } from "react";
import { CustomerSiteFooter } from "./components/CustomerSiteFooter";
import { CustomerDialog } from "./components/details/CustomerDialog";
import {
  Bell as IconBell,
  CalendarDays as IconCalendar,
  Ticket as IconTicket,
  House as IconHome,
  List as IconList,
  Moon as IconMoon,
  ScanLine as IconScan,
  Search as IconSearch,
  Sun as IconSun,
  UserRound as IconUser,
} from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import "./customer-theme.css";
import "./customer-notifications.css";
import { hidePendingNotifications, removeReadNotification, readPreviewNotification, recordNotificationRead, type NotificationReadState, type UnreadPreview } from "./components/account/notificationPreviewState";
import { notificationTarget } from "./components/account/inboxPresentation";
import { appUrl } from "../surfaces/surfaceConfig";
import { useCustomerTheme } from "./CustomerTheme";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui";
function notificationIcon(kind?: string) {
  if (kind?.includes("booking")) return <IconCalendar aria-hidden="true" />;
  if (kind?.includes("queue") || kind?.includes("ticket")) return <IconTicket aria-hidden="true" />;
  return <IconBell aria-hidden="true" />;
}
export function NotificationPreview({ notification, onRead }: { notification: { title: string; body: string; kind?: string; targetUrl?: string | null }; onRead: () => void }) {
  const target = notificationTarget(notification.targetUrl);
  const content = <>{notificationIcon(notification.kind)}<span className="customer-notification-preview-copy"><strong>{notification.title}</strong><span>{notification.body}</span></span></>;
  return target ? (
    <DropdownMenuItem onClick={onRead} render={<Link to={target.to} />} className="customer-notification-preview">{content}</DropdownMenuItem>
  ) : (
    <DropdownMenuItem onClick={onRead} className="customer-notification-preview customer-notification-preview-static">{content}</DropdownMenuItem>
  );
}
type PreviewNotification = { id: string; title: string; body: string; createdAt: string; readAt: string | null; kind: string; targetUrl?: string | null };
function NotificationMenu({ userId, token }: Readonly<{ userId: string; token: string }>) {
  const client = useQueryClient();
  const pending = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [readError, setReadError] = useState(false);
  const previewKey = ["customer-inbox", userId, "unread-preview"] as const;
  function markRead(id: string) {
    void readPreviewNotification(id, pending.current, {
      changed: () => setPendingIds(new Set(pending.current)),
      post: () => {
        setReadError(false);
        return apiRequest(`/account/notifications/${encodeURIComponent(id)}/read`, { method: "POST", token });
      },
      commit: () => {
        client.setQueryData<NotificationReadState>(["customer-inbox", userId, "read-state"], state => recordNotificationRead(state, id, new Date().toISOString()));
        client.setQueryData<UnreadPreview<PreviewNotification>>(previewKey, data => removeReadNotification(data, id));
      },
      refresh: () => client.invalidateQueries({ queryKey: ["customer-inbox", userId] }),
      failed: () => setReadError(true),
    });
  }
  const inbox = useQuery({
    queryKey: ["customer-inbox", userId, "unread-preview"],
    queryFn: () =>
      apiRequest<{ unreadCount: number; notifications: Array<{ id: string; title: string; body: string; createdAt: string; readAt: string | null; kind: string; targetUrl?: string | null }> }>("/account/notifications?limit=3&unread=true", {
        token: token,
      }),
    enabled: !!token,
  });
  const visible = hidePendingNotifications(inbox.data, pendingIds);
  return (
              <DropdownMenu>
                <DropdownMenuTrigger aria-label="Notifications" openOnHover render={<Button variant="outline" size="icon" />}>
                  <IconBell />
                  {typeof visible?.unreadCount === "number" && visible.unreadCount > 0 ? (
                    <span className="customer-unread-count" aria-label={`${visible.unreadCount} unread`}>
                      {visible.unreadCount > 99 ? "99+" : visible.unreadCount}
                    </span>
                  ) : null}
                </DropdownMenuTrigger>
                <DropdownMenuContent className="customer-notification-menu" align="end">
                  <DropdownMenuGroup>
                    {inbox.isLoading ? <p className="customer-notification-menu-state">Loading notifications…</p> : null}
                    {inbox.error ? <p className="customer-notification-menu-state">Notifications unavailable.</p> : null}
                    {readError ? <p role="alert" className="customer-notification-menu-state">Could not mark notification as read. Please try again.</p> : null}
                    {visible?.notifications?.map((notification, index) => (
                      <Fragment key={notification.id}>
                        {index > 0 ? <DropdownMenuSeparator /> : null}
                        <NotificationPreview notification={notification} onRead={() => markRead(notification.id)} />
                      </Fragment>
                    ))}
                    {visible && !visible.notifications.length ? <p className="customer-notification-menu-state">No unread notifications.</p> : null}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem render={<Link to="/inbox" />} className="customer-notification-view-all">View all notifications</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
  );
}
const navigation = [
  { label: "Home", path: "/dashboard", icon: IconHome },
  { label: "Explore", path: "/vendors", icon: IconSearch },
  { label: "Join Queue", path: "/join", icon: IconScan },
  { label: "Lists", path: "/lists", icon: IconList },
  { label: "Profile", path: "/settings", icon: IconUser },
] as const;
const accountLinks = [
  ["Dashboard", "/dashboard"],
  ["Queue Tickets", "/lists/tickets"],
  ["Bookings", "/lists/bookings"],
  ["Settings", "/settings"],
  ["Notifications", "/inbox"],
] as const;
export default function CustomerShell({ children }: { children: ReactNode }) {
  const { user, token, logout } = useAuth();
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const { theme, toggleTheme } = useCustomerTheme();
  const location = useLocation();
  const joinIntent =
    new URLSearchParams(location.search).get("intent") === "join";
  const themeLabel = `Switch to ${theme === "dark" ? "light" : "dark"} mode`;
  function selected(label: string) {
    if (label === "Join Queue")
      return (
        location.pathname === "/join" ||
        location.pathname.startsWith("/join/") ||
        (location.pathname === "/vendors" && joinIntent)
      );
    if (label === "Explore")
      return (
        (location.pathname === "/" ||
          location.pathname.startsWith("/vendors")) &&
        !joinIntent
      );
    if (label === "Home") return location.pathname === "/dashboard";
    if (label === "Lists")
      return (
        /^\/(?:lists(?:\/|$)|account\/(?:lists|tickets|bookings)(?:\/|$))/.test(location.pathname) ||
        location.pathname.startsWith("/ticket/")
      );
    return /^\/(?:settings(?:\/|$)|account\/(?:settings|security|notification-settings|favorites|profile)(?:\/|$))/.test(
      location.pathname,
    );
  }
  return (
    <div className="app-shell customer-app-shell customer-mobile-web">
      <a className="customer-skip-link" href="#customer-content">
        Skip to content
      </a>
      <header className="customer-web-header">
        <a
          href={appUrl("marketing")}
          aria-label="GetPrio home"
          className="customer-brand"
        >
          <img
            src={theme === "dark" ? "/logo-dark.svg" : "/logo.svg"}
            alt="GetPrio"
          />
        </a>
        <div className="customer-web-tools">
          <Button
            variant="outline"
            size="icon"
            aria-label={themeLabel}
            title={themeLabel}
            onPointerDown={toggleTheme}
          >
            {theme === "dark" ? <IconSun /> : <IconMoon />}
          </Button>
          {user ? (
            <>
              <NotificationMenu key={user.id} userId={user.id} token={token!} />
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label="Account menu"
                  className="customer-avatar-trigger"
                  openOnHover
                >
                  <Avatar>
                    {user.avatarUrl ? (
                      <AvatarImage src={user.avatarUrl} alt="" />
                    ) : null}
                    <AvatarFallback>
                      {user.name?.trim().slice(0, 1).toUpperCase() || "U"}
                    </AvatarFallback>
                  </Avatar>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuGroup>
                    {accountLinks.map(([label, path]) => (
                      <DropdownMenuItem key={path} render={<Link to={path} />}>
                        {label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuItem onClick={() => setLogoutOpen(true)}>
                      Logout
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : (
            <Button variant="outline" render={<Link to="/login" />}>
              Sign in
            </Button>
          )}
        </div>
      </header>
      <CustomerDialog
        title="Log out?"
        description="You can sign in again whenever you’re ready."
        open={logoutOpen}
        onOpenChange={setLogoutOpen}
        busy={loggingOut}
        footer={
          <>
            <Button
              variant="outline"
              disabled={loggingOut}
              onClick={() => setLogoutOpen(false)}
            >
              Stay signed in
            </Button>
            <Button
              disabled={loggingOut}
              onClick={async () => {
                setLoggingOut(true);
                try {
                  await logout();
                  setLogoutOpen(false);
                } finally {
                  setLoggingOut(false);
                }
              }}
            >
              Log out
            </Button>
          </>
        }
      />
      <div className="customer-web-layout">
        <nav
          className="customer-web-navigation"
          aria-label="Customer navigation"
        >
          {navigation.map(({ label, path, icon: Icon }) => (
            <Link
              key={label}
              to={path}
              aria-current={selected(label) ? "page" : undefined}
              className={
                selected(label)
                  ? "customer-navigation-item is-current"
                  : "customer-navigation-item"
              }
            >
              <Icon aria-hidden="true" />
              <span>{label}</span>
            </Link>
          ))}
        </nav>
        <main
          id="customer-content"
          className="customer-web-content"
          tabIndex={-1}
        >
          {children}
        </main>
      </div>
      <CustomerSiteFooter />
    </div>
  );
}
