import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { CustomerDrawer, CustomerDrawerClose, CustomerDrawerContent, CustomerDrawerTitle, CustomerDrawerDescription, CustomerDrawerBody } from "../shadcn/drawer";
import { X as IconX } from "lucide-react";
import { Button } from "../ui";
export function ControlledDrawer({
  title,
  description,
  open,
  onOpenChange,
  onOpenChangeComplete,
  finalFocus,
  canClose,
  children,
  footer,
  busy = false,
  containFocus = false,
}: {
  title: string;
  description?: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onOpenChangeComplete?: (v: boolean) => void;
  finalFocus?: RefObject<HTMLElement | null>;
  canClose?: () => boolean;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  containFocus?: boolean;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!containFocus || event.key !== "Tab") return;
    const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.getClientRects().length > 0 && !element.closest("[inert], [hidden], [aria-hidden='true']"));
    if (!elements.length) { event.preventDefault(); event.currentTarget.focus(); return; }
    const index = elements.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && index <= 0) { event.preventDefault(); elements[elements.length - 1].focus(); }
    else if (!event.shiftKey && (index === -1 || index === elements.length - 1)) { event.preventDefault(); elements[0].focus(); }
  }
  return (
    <CustomerDrawer
      open={open}
      onOpenChangeComplete={onOpenChangeComplete}
      onOpenChange={(v, details) => {
        if (!v && (busy || canClose?.() === false)) details.cancel();
        else onOpenChange(v);
      }}
    >
        <CustomerDrawerContent initialFocus={containFocus ? closeRef : undefined} finalFocus={finalFocus} onKeyDown={handleKeyDown}>
          <header>
            <div>
              <CustomerDrawerTitle>{title}</CustomerDrawerTitle>
              <CustomerDrawerDescription>{description || "Review details and available actions."}</CustomerDrawerDescription>
            </div>
            <CustomerDrawerClose
              disabled={busy}
              render={
                <Button ref={closeRef} variant="ghost" size="icon" aria-label="Close drawer" />
              }
            >
              <IconX />
            </CustomerDrawerClose>
          </header>
          <CustomerDrawerBody>{children}</CustomerDrawerBody>
          <footer className="customer-drawer-footer">
            {footer || (
              <CustomerDrawerClose disabled={busy} render={<Button type="button" variant="outline" />}>
                Close
              </CustomerDrawerClose>
            )}
          </footer>
        </CustomerDrawerContent>
    </CustomerDrawer>
  );
}
