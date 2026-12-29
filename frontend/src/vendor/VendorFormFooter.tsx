import { useEffect, useRef, type ReactNode } from "react";

export function VendorFormFooter({
  children,
  surface = "page",
}: {
  children: ReactNode;
  surface?: "page" | "card";
}) {
  const footerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const footer = footerRef.current;
    const scope = footer?.parentElement;
    if (!footer || !scope) return;

    let frame = 0;
    const revealFocusedControl = (event: FocusEvent) => {
      const control = event.target;
      if (!(control instanceof HTMLElement) || footer.contains(control)) return;

      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (control !== document.activeElement) return;
        const actionArea = footer.getBoundingClientRect();
        const field = control.getBoundingClientRect();
        if (field.bottom > actionArea.top - 8 && field.top < actionArea.bottom) {
          control.scrollIntoView({ block: "center", inline: "nearest" });
        }
      });
    };

    scope.addEventListener("focusin", revealFocusedControl);
    return () => {
      scope.removeEventListener("focusin", revealFocusedControl);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <footer
      ref={footerRef}
      className="location-editor-footer"
      data-slot="vendor-form-footer"
      data-surface={surface}
    >
      {children}
    </footer>
  );
}
