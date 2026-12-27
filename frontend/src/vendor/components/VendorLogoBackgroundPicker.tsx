import { useId, useState } from "react";
import { IconChevronDown } from "@tabler/icons-react";
import { HexAlphaColorPicker } from "react-colorful";
import { logoColorParts, normalizeLogoBackgroundColor } from "../logoBackgroundColor";
import { Button } from "./ui/button";
import { Field, FieldError, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "./ui/popover";
import "./VendorLogoBackgroundPicker.css";

type Props = {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
};

export function VendorLogoBackgroundPicker({ value, disabled, onChange }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const normalized = normalizeLogoBackgroundColor(value);
  const color = normalized || "#FFFFFFFF";
  const opacity = logoColorParts(color).opacity;

  function updateColor(hex: string) {
    const normalizedHex = normalizeLogoBackgroundColor(hex.length === 7 ? `${hex}FF` : hex);
    if (normalizedHex) onChange(normalizedHex);
    setDraft(null);
  }

  return (
    <Field data-disabled={disabled} data-invalid={normalized === null}>
      <FieldLabel htmlFor={id}>Logo background color</FieldLabel>
      <Popover open={open && !disabled} onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setDraft(null);
      }}>
        <PopoverTrigger
          id={id}
          disabled={disabled}
          aria-describedby={`${id}-value`}
          aria-invalid={normalized === null}
          render={<Button variant="outline" className="v:justify-start v:gap-2.5" />}
        >
          <span className="vendor-logo-color-swatch" aria-hidden="true">
            <span style={{ backgroundColor: normalized || undefined }} />
          </span>
          <span id={`${id}-value`}>{normalized || "Default background"}</span>
          <IconChevronDown className="v:ml-auto" data-icon="inline-end" aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent align="start" className="vendor-logo-color-popover v:max-w-[calc(100vw-2rem)]">
          <PopoverTitle className="v:sr-only">Logo background color</PopoverTitle>
          {/* Adapt the ReUI Opacity example to the profile color's stored hex alpha format. */}
          <HexAlphaColorPicker color={color} onChange={updateColor} />
          <p className="v:my-0 v:text-xs v:text-muted-foreground">Opacity {opacity}%</p>
          <Field>
            <FieldLabel htmlFor={`${id}-hex`}>Hex color</FieldLabel>
            <Input
              id={`${id}-hex`}
              autoComplete="off"
              spellCheck={false}
              maxLength={9}
              value={draft ?? color}
              onChange={(event) => {
                const hex = event.currentTarget.value;
                if (normalizeLogoBackgroundColor(hex)) {
                  updateColor(hex);
                } else {
                  setDraft(hex);
                }
              }}
              onBlur={() => {
                if (draft && /^#[\da-f]{6}$/i.test(draft)) updateColor(`${draft}${color.slice(7)}`);
                else setDraft(null);
              }}
            />
          </Field>
          <Button type="button" variant="ghost" disabled={normalized === ""} onClick={() => {
            onChange("");
            setOpen(false);
            setDraft(null);
          }}>
            Use default background
          </Button>
        </PopoverContent>
      </Popover>
      {normalized === null && <FieldError>Choose a color or use the default background.</FieldError>}
    </Field>
  );
}
