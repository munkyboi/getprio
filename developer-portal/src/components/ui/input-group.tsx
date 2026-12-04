// Adapted from the shadcn/ui base-nova Input Group registry for Developer's
// consumed password controls. Native group semantics and palette are local.
import type { ComponentProps } from "react";
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { Input } from "./input";

function InputGroup(props: ComponentProps<"fieldset">) {
  return <fieldset data-slot="input-group" {...props} />;
}

function InputGroupAddon({ align = "inline-start", ...props }: ComponentProps<"div"> & { align?: "inline-start" | "inline-end" }) {
  return <div data-slot="input-group-addon" data-align={align} {...props} />;
}

function InputGroupButton(props: ButtonPrimitive.Props) {
  return <ButtonPrimitive data-slot="button" {...props} />;
}

function InputGroupInput(props: ComponentProps<"input">) {
  return <Input data-slot="input-group-control" {...props} />;
}

export { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput };
