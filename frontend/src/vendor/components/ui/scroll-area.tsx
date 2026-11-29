import * as React from "react"
import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area"
import { cn } from "cn"

function ScrollArea({
  className,
  children,
  horizontal = false,
  viewportProps,
  ...props
}: ScrollAreaPrimitive.Root.Props & { horizontal?: boolean; viewportProps?: ScrollAreaPrimitive.Viewport.Props }) {
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn("v:relative", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        className="v:size-full v:rounded-[inherit] v:transition-[color,box-shadow] v:outline-none v:focus-visible:ring-[3px] v:focus-visible:ring-ring/50 v:focus-visible:outline-1"
        {...viewportProps}
      >
        <ScrollAreaPrimitive.Content data-slot="scroll-area-content">
          {children}
        </ScrollAreaPrimitive.Content>
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar orientation={horizontal ? "horizontal" : "vertical"} />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  )
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "v:flex v:touch-none v:p-px v:transition-colors v:select-none v:data-horizontal:h-2.5 v:data-horizontal:flex-col v:data-horizontal:border-t v:data-horizontal:border-t-transparent v:data-vertical:h-full v:data-vertical:w-2.5 v:data-vertical:border-l v:data-vertical:border-l-transparent",
        className
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        data-slot="scroll-area-thumb"
        className="v:relative v:flex-1 v:rounded-full v:bg-border"
      />
    </ScrollAreaPrimitive.Scrollbar>
  )
}

export { ScrollArea, ScrollBar }
