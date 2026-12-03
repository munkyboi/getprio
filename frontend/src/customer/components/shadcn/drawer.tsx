import * as React from "react";
import { Drawer as DrawerPrimitive } from "@base-ui/react/drawer";
import { cn } from "cn";
import { ScrollArea } from "./scroll-area";

// Derived from the official shadcn/ui Base UI Drawer registry, revision
// c1ead5c92572ce6e95dc7bb3221feaf2b3aa59a7:
// https://github.com/shadcn-ui/ui/blob/c1ead5c92572ce6e95dc7bb3221feaf2b3aa59a7/apps/v4/registry/bases/base/ui/drawer.tsx
// Customer adaptations: responsive direction, existing theme classes, a
// nested close surface that honors dirty guards, and keyboard-aware forms.
type DrawerContextValue = { showSwipeHandle: boolean };
const DrawerContext = React.createContext<DrawerContextValue | null>(null);

function Drawer({ showSwipeHandle = false, ...props }: DrawerPrimitive.Root.Props & { showSwipeHandle?: boolean }) {
  const contextValue = React.useMemo(() => ({ showSwipeHandle }), [showSwipeHandle]);
  return (
    <DrawerContext.Provider value={contextValue}>
      <DrawerPrimitive.Root data-slot="customer-drawer" {...props} />
    </DrawerContext.Provider>
  );
}

function useCustomerDrawerDirection() {
  const [mobile, setMobile] = React.useState(() =>
    typeof window !== "undefined" && window.matchMedia("(max-width: 959px)").matches,
  );
  React.useEffect(() => {
    const query = window.matchMedia("(max-width: 959px)");
    const update = () => setMobile(query.matches);
    query.addEventListener("change", update);
    update();
    return () => query.removeEventListener("change", update);
  }, []);
  return mobile ? "down" : "right";
}

function CustomerDrawer(props: Omit<DrawerPrimitive.Root.Props, "swipeDirection">) {
  return <Drawer swipeDirection={useCustomerDrawerDirection()} showSwipeHandle {...props} />;
}
function DrawerTrigger(props: DrawerPrimitive.Trigger.Props) {
  return <DrawerPrimitive.Trigger data-slot="customer-drawer-trigger" {...props} />;
}
function DrawerClose(props: DrawerPrimitive.Close.Props) {
  return <DrawerPrimitive.Close data-slot="customer-drawer-close" {...props} />;
}
function DrawerPortal(props: DrawerPrimitive.Portal.Props) {
  return <DrawerPrimitive.Portal data-slot="customer-drawer-portal" {...props} />;
}
function DrawerOverlay(props: DrawerPrimitive.Backdrop.Props) {
  return <DrawerPrimitive.Backdrop data-slot="customer-drawer-backdrop" className="customer-drawer-backdrop" {...props} />;
}
function DrawerSwipeHandle() {
  return <div data-slot="customer-drawer-swipe-handle" className="customer-drawer-grabber" aria-hidden="true"><span /></div>;
}
function DrawerBody({ children }: Readonly<{ children: React.ReactNode }>) {
  return <ScrollArea className="customer-drawer-body"><div className="customer-drawer-body-content">{children}</div></ScrollArea>;
}
function DrawerTitle(props: DrawerPrimitive.Title.Props) {
  return <DrawerPrimitive.Title data-slot="customer-drawer-title" {...props} />;
}
function DrawerDescription(props: DrawerPrimitive.Description.Props) {
  return <DrawerPrimitive.Description data-slot="customer-drawer-description" {...props} />;
}

function DrawerContent({ className, children, nested = false, ...props }: DrawerPrimitive.Popup.Props & { nested?: boolean }) {
  const context = React.useContext(DrawerContext);
  if (!context) throw new Error("DrawerContent must be used within a Drawer.");
  return (
    <DrawerPrimitive.VirtualKeyboardProvider>
      <DrawerPortal>
        {nested ? (
          <DrawerClose
            nativeButton={false}
            render={<div data-slot="customer-drawer-backdrop" aria-hidden="true" tabIndex={-1} className="customer-drawer-backdrop customer-drawer-nested-backdrop" />}
          />
        ) : <DrawerOverlay />}
        <DrawerPrimitive.Viewport
          data-slot="customer-drawer-viewport"
          className={cn("customer-drawer-viewport", nested && "customer-drawer-nested-viewport")}
        >
          <DrawerPrimitive.Popup data-slot="customer-drawer-popup" className={cn("customer-vendor-drawer", className)} {...props}>
            {context.showSwipeHandle && <DrawerSwipeHandle />}
            <DrawerPrimitive.Content data-slot="customer-drawer-content" className="customer-drawer-content">
              {children}
            </DrawerPrimitive.Content>
          </DrawerPrimitive.Popup>
        </DrawerPrimitive.Viewport>
      </DrawerPortal>
    </DrawerPrimitive.VirtualKeyboardProvider>
  );
}

export {
  CustomerDrawer,
  DrawerTrigger as CustomerDrawerTrigger,
  DrawerClose as CustomerDrawerClose,
  DrawerContent as CustomerDrawerContent,
  DrawerTitle as CustomerDrawerTitle,
  DrawerDescription as CustomerDrawerDescription,
  DrawerBody as CustomerDrawerBody,
};
