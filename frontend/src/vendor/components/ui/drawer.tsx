// Derived from shadcn/ui Base UI drawer registry (base-nova); Vendor adds a portal container.
import * as React from "react"
import { Drawer as DrawerPrimitive } from "@base-ui/react/drawer"
import { cn } from "cn"

type DrawerContextProps = {
  hasSnapPoints: boolean
  modal: DrawerPrimitive.Root.Props["modal"]
  showSwipeHandle: boolean
  swipeDirection: NonNullable<DrawerPrimitive.Root.Props["swipeDirection"]>
}

const DrawerContext = React.createContext<DrawerContextProps | null>(null)

function useDrawer() {
  const context = React.useContext(DrawerContext)

  if (!context) {
    throw new Error("useDrawer must be used within a Drawer.")
  }

  return context
}

function Drawer({
  modal = true,
  showSwipeHandle = false,
  snapPoints,
  swipeDirection = "down",
  ...props
}: DrawerPrimitive.Root.Props & {
  showSwipeHandle?: boolean
}) {
  const hasSnapPoints = snapPoints != null && snapPoints.length > 0
  const contextValue = React.useMemo(
    () => ({ hasSnapPoints, modal, showSwipeHandle, swipeDirection }),
    [hasSnapPoints, modal, showSwipeHandle, swipeDirection]
  )

  return (
    <DrawerContext.Provider value={contextValue}>
      <DrawerPrimitive.Root
        data-slot="drawer"
        modal={modal}
        snapPoints={snapPoints}
        swipeDirection={swipeDirection}
        {...props}
      />
    </DrawerContext.Provider>
  )
}

function DrawerTrigger({ ...props }: DrawerPrimitive.Trigger.Props) {
  return <DrawerPrimitive.Trigger data-slot="drawer-trigger" {...props} />
}

function DrawerPortal({ ...props }: DrawerPrimitive.Portal.Props) {
  return <DrawerPrimitive.Portal data-slot="drawer-portal" {...props} />
}

function DrawerClose({ ...props }: DrawerPrimitive.Close.Props) {
  return <DrawerPrimitive.Close data-slot="drawer-close" {...props} />
}

function DrawerOverlay({
  className,
  ...props
}: DrawerPrimitive.Backdrop.Props) {
  return (
    <DrawerPrimitive.Backdrop
      data-slot="drawer-overlay"
      className={cn(
        "v:fixed v:inset-0 v:z-50 v:min-h-dvh v:bg-black/10 v:opacity-[max(var(--drawer-overlay-min-opacity,0),calc(1-var(--drawer-swipe-progress)))] v:transition-opacity v:duration-450 v:ease-[cubic-bezier(0.32,0.72,0,1)] v:select-none v:data-ending-style:pointer-events-none v:data-ending-style:opacity-0 v:data-ending-style:duration-[calc(var(--drawer-swipe-strength)*400ms)] v:data-snap-points:[--drawer-overlay-min-opacity:0.5] v:data-starting-style:opacity-0 v:data-swiping:duration-0 v:supports-backdrop-filter:backdrop-blur-xs v:supports-[-webkit-touch-callout:none]:absolute",
        className
      )}
      {...props}
    />
  )
}

function DrawerSwipeHandle({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-swipe-handle"
      aria-hidden="true"
      className={cn(
        "v:relative v:z-10 v:flex v:shrink-0 v:cursor-grab v:transition-opacity v:duration-200 v:group-data-nested-drawer-open/drawer-popup:opacity-0 v:group-data-nested-drawer-swiping/drawer-popup:opacity-100 v:group-data-[swipe-axis=x]/drawer-popup:h-full v:group-data-[swipe-axis=x]/drawer-popup:w-3 v:group-data-[swipe-axis=x]/drawer-popup:items-center v:group-data-[swipe-axis=y]/drawer-popup:h-3 v:group-data-[swipe-axis=y]/drawer-popup:w-full v:group-data-[swipe-axis=y]/drawer-popup:justify-center v:group-data-[swipe-direction=down]/drawer-popup:items-end v:group-data-[swipe-direction=left]/drawer-popup:order-last v:group-data-[swipe-direction=left]/drawer-popup:justify-start v:group-data-[swipe-direction=right]/drawer-popup:justify-end v:group-data-[swipe-direction=up]/drawer-popup:order-last v:group-data-[swipe-direction=up]/drawer-popup:items-start v:after:block v:after:shrink-0 v:after:rounded-full v:after:bg-muted v:group-data-[swipe-axis=x]/drawer-popup:after:h-24 v:group-data-[swipe-axis=x]/drawer-popup:after:w-1 v:group-data-[swipe-axis=y]/drawer-popup:after:h-1 v:group-data-[swipe-axis=y]/drawer-popup:after:w-24 v:active:cursor-grabbing",
        className
      )}
      {...props}
    />
  )
}

function DrawerContent({
  className,
  children,
  container,
  ...props
}: DrawerPrimitive.Popup.Props & { container?: DrawerPrimitive.Portal.Props["container"] }) {
  const { hasSnapPoints, modal, showSwipeHandle, swipeDirection } = useDrawer()
  const swipeAxis =
    swipeDirection === "down" || swipeDirection === "up" ? "y" : "x"

  return (
    <DrawerPortal data-slot="drawer-portal" container={container}>
      {modal === true && (
        <DrawerOverlay data-snap-points={hasSnapPoints ? "" : undefined} />
      )}
      <DrawerPrimitive.Viewport
        data-slot="drawer-viewport"
        data-modal={modal}
        className="v:pointer-events-none v:fixed v:inset-0 v:z-50 v:select-none v:data-[modal=true]:pointer-events-auto"
      >
        <DrawerPrimitive.Popup
          data-slot="drawer-popup"
          data-swipe-axis={swipeAxis}
          data-snap-points={hasSnapPoints ? "" : undefined}
          className={cn(
            // Base.
            "v:group/drawer-popup v:pointer-events-auto v:fixed v:z-50 v:m-(--drawer-inset,0px) v:flex v:h-(--drawer-content-height) v:max-h-(--drawer-content-max-height,none) v:min-h-0 v:w-(--drawer-content-width,auto) v:transform-[translate3d(var(--translate-x,0px),var(--translate-y,0px),0)_scale(var(--stack-scale))] v:flex-col v:bg-popover v:text-sm v:text-popover-foreground v:transition-[transform,height,opacity,filter] v:duration-450 v:ease-[cubic-bezier(0.22,1,0.36,1)] v:will-change-transform v:outline-none v:select-none v:[interpolate-size:allow-keywords] v:data-[swipe-direction=down]:rounded-t-xl v:data-[swipe-direction=down]:border-t v:data-[swipe-direction=left]:rounded-r-xl v:data-[swipe-direction=left]:border-r v:data-[swipe-direction=right]:rounded-l-xl v:data-[swipe-direction=right]:border-l v:data-[swipe-direction=up]:rounded-b-xl v:data-[swipe-direction=up]:border-b",
            // Nested.
            "v:data-nested-drawer-open:overflow-hidden v:data-nested-drawer-open:brightness-95",
            // Bleed.
            "v:after:pointer-events-none v:after:absolute v:after:bg-(--drawer-bleed-background,var(--color-popover)) v:data-[swipe-axis=x]:after:inset-y-0 v:data-[swipe-axis=x]:after:w-(--bleed) v:data-[swipe-axis=y]:after:inset-x-0 v:data-[swipe-axis=y]:after:h-(--bleed) v:data-[swipe-direction=down]:after:top-full v:data-[swipe-direction=left]:after:right-full v:data-[swipe-direction=right]:after:left-full v:data-[swipe-direction=up]:after:bottom-full",
            // Sizing.
            "v:[--drawer-content-height:var(--drawer-height,auto)] v:data-[swipe-axis=x]:[--drawer-content-width:75%] v:data-[swipe-axis=y]:[--drawer-content-max-height:calc(100dvh-6rem)] v:data-[swipe-axis=y]:data-snap-points:[--drawer-content-height:100dvh] v:data-[swipe-axis=x]:sm:[--drawer-content-width:24rem]",
            // Stack.
            "v:[--bleed:3rem] v:[--peek:1rem] v:[--stack-height:var(--drawer-frontmost-height,var(--drawer-height,0px))] v:[--stack-peek-offset:max(0px,calc((var(--nested-drawers)-var(--stack-progress))*var(--peek)))] v:[--stack-progress:clamp(0,var(--drawer-swipe-progress),1)] v:[--stack-scale-base:max(0,calc(1-(var(--nested-drawers)*var(--stack-step))))] v:[--stack-scale:clamp(0,calc(var(--stack-scale-base)+(var(--stack-step)*var(--stack-progress))),1)] v:[--stack-shrink:calc(1-var(--stack-scale))] v:[--stack-step:0.05]",
            // Transitions.
            "v:data-ending-style:transform-(--closed-transform) v:data-ending-style:opacity-[0.9999] v:data-ending-style:duration-[calc(var(--drawer-swipe-strength)*400ms)] v:data-nested-drawer-swiping:duration-0 v:data-ending-style:data-nested-drawer-swiping:duration-[calc(var(--drawer-swipe-strength)*400ms)] v:data-starting-style:transform-(--closed-transform) v:data-swiping:duration-0 v:data-ending-style:data-swiping:duration-[calc(var(--drawer-swipe-strength)*400ms)]",
            // Axis: y.
            "v:data-[swipe-axis=y]:inset-x-0 v:data-[swipe-axis=y]:data-nested-drawer-open:h-(--stack-height)",
            // Axis: x.
            "v:data-[swipe-axis=x]:inset-y-0 v:data-[swipe-axis=x]:flex-row",
            // Direction: down.
            "v:data-[swipe-direction=down]:bottom-0 v:data-[swipe-direction=down]:origin-bottom v:data-[swipe-direction=down]:[--closed-transform:translate3d(0,calc(100%+var(--drawer-inset,0px)+2px),0)] v:data-[swipe-direction=down]:[--translate-y:calc(var(--drawer-snap-point-offset,0px)+var(--drawer-swipe-movement-y)-var(--stack-peek-offset)-(var(--stack-shrink)*var(--stack-height)))]",
            // Direction: up.
            "v:data-[swipe-direction=up]:top-0 v:data-[swipe-direction=up]:origin-top v:data-[swipe-direction=up]:[--closed-transform:translate3d(0,calc(-100%-var(--drawer-inset,0px)-2px),0)] v:data-[swipe-direction=up]:[--translate-y:calc(var(--drawer-snap-point-offset,0px)+var(--drawer-swipe-movement-y)+var(--stack-peek-offset)+(var(--stack-shrink)*var(--stack-height)))]",
            // Direction: left.
            "v:data-[swipe-direction=left]:left-0 v:data-[swipe-direction=left]:origin-left v:data-[swipe-direction=left]:[--closed-transform:translate3d(calc(-100%-var(--drawer-inset,0px)-2px),0,0)] v:data-[swipe-direction=left]:[--translate-x:calc(var(--drawer-swipe-movement-x)+var(--stack-peek-offset)+(var(--stack-shrink)*100%))]",
            // Direction: right.
            "v:data-[swipe-direction=right]:right-0 v:data-[swipe-direction=right]:origin-right v:data-[swipe-direction=right]:[--closed-transform:translate3d(calc(100%+var(--drawer-inset,0px)+2px),0,0)] v:data-[swipe-direction=right]:[--translate-x:calc(var(--drawer-swipe-movement-x)-var(--stack-peek-offset)-(var(--stack-shrink)*100%))]",
            className
          )}
          {...props}
        >
          {showSwipeHandle && <DrawerSwipeHandle />}
          <DrawerPrimitive.Content
            data-slot="drawer-content"
            className={cn(
              "v:flex v:min-h-0 v:flex-1 v:flex-col v:overflow-hidden v:overscroll-contain v:rounded-[inherit] v:transition-opacity v:duration-300 v:ease-[cubic-bezier(0.45,1.005,0,1.005)] v:select-text v:group-data-nested-drawer-open/drawer-popup:opacity-0 v:group-data-nested-drawer-swiping/drawer-popup:opacity-100 v:group-data-swiping/drawer-popup:select-none"
            )}
          >
            {children}
          </DrawerPrimitive.Content>
        </DrawerPrimitive.Popup>
      </DrawerPrimitive.Viewport>
    </DrawerPortal>
  )
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn(
        "v:flex v:shrink-0 v:flex-col v:gap-0.5 v:p-4 v:pb-0 v:group-data-[swipe-axis=y]/drawer-popup:text-center v:md:gap-0.5 v:md:text-left",
        className
      )}
      {...props}
    />
  )
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn("v:mt-auto v:flex v:shrink-0 v:flex-col v:gap-2 v:p-4 v:pt-0", className)}
      {...props}
    />
  )
}

function DrawerTitle({ className, ...props }: DrawerPrimitive.Title.Props) {
  return (
    <DrawerPrimitive.Title
      data-slot="drawer-title"
      className={cn(
        "v: v:text-base v:font-medium v:text-foreground",
        className
      )}
      {...props}
    />
  )
}

function DrawerDescription({
  className,
  ...props
}: DrawerPrimitive.Description.Props) {
  return (
    <DrawerPrimitive.Description
      data-slot="drawer-description"
      className={cn("v:text-sm v:text-balance v:text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerSwipeHandle,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
}
