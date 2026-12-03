import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
const FooterTarget = createContext<HTMLDivElement | null>(null);
export function CustomerDrawerActions({ children }: { children: ReactNode }) {
  const target = useContext(FooterTarget);
  return target ? createPortal(children, target) : children;
}
import { CustomerDrawer, CustomerDrawerTrigger, CustomerDrawerClose, CustomerDrawerContent, CustomerDrawerTitle, CustomerDrawerDescription, CustomerDrawerBody } from "../shadcn/drawer";
import { X as IconX } from "lucide-react";
import { Button } from "../ui";

// One mounted drawer changes placement through CSS, preserving content on resize.
export function ResponsiveDrawer({
  title,
  open,
  onOpenChange,
  description,
  trigger,
  children,
  footer,
  busy = false,
  canClose,
  triggerVariant = "outline",
}: {
  title: string;
  open?: boolean;
  onOpenChange?: (value: boolean) => void;
  description?: string;
  trigger: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  canClose?: () => boolean;
  triggerVariant?: "outline" | "ghost";
}) {
  const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null);
  return (
    <CustomerDrawer
      open={open}
      onOpenChange={(value, details) => {
        if (!value && (busy || canClose?.() === false)) {
          details.cancel();
          return;
        }
        onOpenChange?.(value);
      }}
    >
      <CustomerDrawerTrigger aria-label={title} render={<Button type="button" variant={triggerVariant} />}>
        {trigger}
      </CustomerDrawerTrigger>
        <CustomerDrawerContent>
          <header>
            <div>
              <CustomerDrawerTitle>{title}</CustomerDrawerTitle>
              <CustomerDrawerDescription>{description || "Review details and available actions."}</CustomerDrawerDescription>
            </div>
            <CustomerDrawerClose
              disabled={busy}
              render={
                <Button type="button" variant="ghost" size="icon" aria-label="Close drawer" />
              }
            >
              <IconX />
            </CustomerDrawerClose>
          </header>
          <CustomerDrawerBody>
            <FooterTarget.Provider value={footerTarget}>
              {children}
            </FooterTarget.Provider>
          </CustomerDrawerBody>
          <footer className="customer-drawer-footer">
            <div
              className="customer-drawer-action-target"
              ref={setFooterTarget}
            />
            {footer || (
              <CustomerDrawerClose
                disabled={busy}
                render={<Button type="button" variant={triggerVariant} />}
              >
                Close
              </CustomerDrawerClose>
            )}
          </footer>
        </CustomerDrawerContent>
    </CustomerDrawer>
  );
}
