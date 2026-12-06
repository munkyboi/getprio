import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  useRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  CustomerDrawer,
  CustomerDrawerClose,
  CustomerDrawerContent,
  CustomerDrawerDescription,
  CustomerDrawerTitle,
  CustomerDrawerTrigger,
  CustomerDrawerBody,
} from "../shadcn/drawer";
import { CustomerDialog } from "../details/CustomerDialog";
import { Button } from "../ui";
import { ResponsiveDrawer } from "../vendor/ResponsiveDrawer";
import { X as IconX } from "lucide-react";
type CommandState = { busy: boolean; dirty: boolean; discard?: () => void };
const CommandContext = createContext<
  ((key: string, state: CommandState | null) => void) | null
>(null);
const ChildFooterTarget = createContext<HTMLDivElement | null>(null);
export function PersonalInfoChildActions({ children }: { children: ReactNode }) {
  const target = useContext(ChildFooterTarget);
  return target ? createPortal(children, target) : null;
}
// Observe existing controller state only; commands and OTP effects stay in their owners.
export function usePersonalInfoCommand(
  key: string,
  busy: boolean,
  dirty: boolean,
  onDiscard?: () => void,
) {
  const report = useContext(CommandContext);
  const discardRef = useRef(onDiscard);
  useLayoutEffect(() => { discardRef.current = onDiscard; }, [onDiscard]);
  useLayoutEffect(() => {
    report?.(key, { busy, dirty, discard: () => discardRef.current?.() });
    return () => report?.(key, null);
  }, [report, key, busy, dirty]);
}
export function PersonalInfoDrawer({
  children,
  trigger,
  footer,
  busy,
  dirty,
  onDiscard,
  open: controlledOpen,
  onOpenChange,
  title = "Personal info",
  description = "Keep your contact details up to date.",
}: {
  children: ReactNode;
  trigger: ReactNode;
  footer: ReactNode;
  busy: boolean;
  dirty: boolean;
  onDiscard: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: string;
  description?: string;
}) {
  const [commands, setCommands] = useState<Record<string, CommandState>>({});
  const report = useCallback(
    (key: string, state: CommandState | null) =>
      setCommands((current) => {
        const next = { ...current };
        if (state) next[key] = state;
        else delete next[key];
        return next;
      }),
    [],
  );
  const [discard, setDiscard] = useState(false),
    [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const blocked = busy || Object.values(commands).some((value) => value.busy);
  const hasDraft =
    dirty || Object.values(commands).some((value) => value.dirty);
  return (
    <CommandContext.Provider value={report}>
      <ResponsiveDrawer
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={description}
        trigger={trigger}
        footer={
          <>
            {footer}
            <CustomerDrawerClose
              disabled={blocked}
              render={<Button variant="outline" />}
            >
              Cancel
            </CustomerDrawerClose>
          </>
        }
        busy={blocked}
        canClose={() => {
          if (hasDraft) {
            setDiscard(true);
            return false;
          }
          return true;
        }}
      >
        {children}
      </ResponsiveDrawer>
      <CustomerDialog
        title="Discard unsaved changes?"
        description="Your changes have not been saved."
        open={discard}
        onOpenChange={setDiscard}
        footer={
          <>
            <Button variant="outline" onClick={() => setDiscard(false)}>
              Keep editing
            </Button>
            <Button
              onClick={() => {
                Object.values(commands).forEach((command) =>
                  command.discard?.(),
                );
                onDiscard();
                setDiscard(false);
                setOpen(false);
              }}
            >
              Discard changes
            </Button>
          </>
        }
      />
    </CommandContext.Provider>
  );
}

export function PersonalInfoChildDrawer({
  title,
  description,
  trigger,
  children,
  busy,
  dirty,
  onDiscard,
}: Readonly<{
  title: string;
  description: string;
  trigger: string;
  children: ReactNode;
  busy: boolean;
  dirty: boolean;
  onDiscard: () => void;
}>) {
  const [open, setOpen] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null);

  return (
    <>
      <CustomerDrawer
        open={open}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen && (busy || dirty)) {
            details.cancel();
            if (!busy) setDiscard(true);
            return;
          }
          setOpen(nextOpen);
        }}
      >
        <CustomerDrawerTrigger
          render={
            <Button
              type="button"
              variant="link"
              className="customer-contact-change-link"
            />
          }
        >
          {trigger}
        </CustomerDrawerTrigger>
        <CustomerDrawerContent nested>
          <header>
            <div>
              <CustomerDrawerTitle>{title}</CustomerDrawerTitle>
              <CustomerDrawerDescription>{description}</CustomerDrawerDescription>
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
            <ChildFooterTarget.Provider value={footerTarget}>
              {children}
            </ChildFooterTarget.Provider>
          </CustomerDrawerBody>
          <footer className="customer-drawer-footer">
            <div className="customer-drawer-action-target" ref={setFooterTarget} />
            <CustomerDrawerClose disabled={busy} render={<Button type="button" variant="outline" />}>
              Back to Personal info
            </CustomerDrawerClose>
          </footer>
        </CustomerDrawerContent>
      </CustomerDrawer>
      <CustomerDialog
        title="Discard unsaved changes?"
        description="Your changes have not been saved."
        open={discard}
        onOpenChange={setDiscard}
        footer={
          <>
            <Button variant="outline" onClick={() => setDiscard(false)}>
              Keep editing
            </Button>
            <Button
              onClick={() => {
                onDiscard();
                setDiscard(false);
                setOpen(false);
              }}
            >
              Discard changes
            </Button>
          </>
        }
      />
    </>
  );
}
