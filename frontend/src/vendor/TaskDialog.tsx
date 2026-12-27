import { TaskDialogBody } from "./TaskDialogBody";
import { scrollTaskControlIntoView } from "./taskDialogFocus";
import { cn } from "cn";
import { Button } from "./components/ui/button";
import { useCallback, useContext, useRef, type ReactNode, type RefObject } from "react";
import { VendorPortal } from "./portal";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./components/ui/dialog";

type Props = {
  opened: boolean;
  onClose: () => void;
  busy?: boolean;
  eyebrow?: string;
  headingEyebrow?: string;
  title: string;
  description?: string;
  children: ReactNode;
  footer: ReactNode;
  bodyOverlay?: ReactNode;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  localOverlayRoot?: boolean;
};
export function TaskDialog({
  opened,
  onClose,
  busy = false,
  title,
  headingEyebrow,
  description,
  children,
  footer,
  bodyOverlay,
  className,
  initialFocus,
  localOverlayRoot = false,
}: Props) {
  const stopFocusObserver = useRef<(() => void) | null>(null);
  const localPortal = useRef<HTMLDivElement>(null);
  const inheritedPortal = useContext(VendorPortal);
  const mainRef = useCallback((main: HTMLDivElement | null) => {
    stopFocusObserver.current?.();
    stopFocusObserver.current = null;
    if (!main) return;
    const revealActive = () => {
      const control = main.ownerDocument.activeElement;
      if (control instanceof HTMLElement)
        scrollTaskControlIntoView(main, control);
    };
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(revealActive);
    observer?.observe(main);
    for (const child of main.children) observer?.observe(child);
    window.addEventListener("resize", revealActive);
    window.visualViewport?.addEventListener("resize", revealActive);
    stopFocusObserver.current = () => {
      observer?.disconnect();
      window.removeEventListener("resize", revealActive);
      window.visualViewport?.removeEventListener("resize", revealActive);
    };
  }, []);
  const main = (
        <div
          ref={mainRef}
          className="queue-dialog-main"
          onFocusCapture={(event) => {
            const main = event.currentTarget,
              control = event.target;
            if (!(control instanceof HTMLElement)) return;
            queueMicrotask(() => {
              if (document.activeElement === control)
                scrollTaskControlIntoView(main, control);
            });
          }}
        >
          {children}
        </div>
  );
  return (
    <Dialog
      open={opened}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      disablePointerDismissal={busy}
    >
      <DialogContent
        initialFocus={initialFocus}
        showCloseButton={!busy}
        className={cn("queue-task-dialog", className)}
      >
        <VendorPortal.Provider value={localOverlayRoot ? localPortal : inheritedPortal}>
        <DialogHeader className="queue-dialog-header">
          <DialogTitle>
            {headingEyebrow ? <span className="vendor-eyebrow">{headingEyebrow}</span> : null}
            <span className="queue-dialog-title">{title}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogDescription
          className={description ? "queue-dialog-guidance" : "v:sr-only"}
        >
          {description || "Review the details and choose an action."}
        </DialogDescription>
        {bodyOverlay !== undefined ? <TaskDialogBody overlay={bodyOverlay}>{main}</TaskDialogBody> : main}
        <div className="queue-dialog-footer">{footer}</div>
        {localOverlayRoot ? <div ref={localPortal} /> : null}
        </VendorPortal.Provider>
      </DialogContent>
    </Dialog>
  );
}
export function QueueConfirmation({
  opened,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  confirmColor = "red",
  loading = false,
  onConfirm,
  onClose,
  eyebrow = "QUEUE ACTION",
  error,
  bookingStyle,
}: {
  opened: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  confirmColor?: string;
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  eyebrow?: string;
  error?: string;
  bookingStyle?: "cancel" | "late";
}) {
  const dismissRef = useRef<HTMLButtonElement>(null);
  return (
    <TaskDialog
      opened={opened}
      onClose={onClose}
      busy={loading}
      eyebrow={eyebrow}
      title={title}
      description={bookingStyle ? description : undefined}
      className={bookingStyle ? "booking-confirmation-dialog" : undefined}
      initialFocus={bookingStyle ? dismissRef : undefined}
      footer={
        <>
          <Button ref={dismissRef} variant="outline" disabled={loading} onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button
            data-booking-confirmation={bookingStyle}
            variant={confirmColor === "red" ? "destructive" : "default"}
            disabled={loading}
            aria-busy={loading}
            onClick={onConfirm}
          >
            {loading ? "Working…" : confirmLabel}
          </Button>
        </>
      }
    >
      {!bookingStyle ? <p>{description}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </TaskDialog>
  );
}
