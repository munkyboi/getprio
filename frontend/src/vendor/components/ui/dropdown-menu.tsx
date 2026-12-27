import * as React from "react";
import { Menu } from "@base-ui/react/menu";
import { VendorPortal } from "../../portal";

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;
export const DropdownMenuItem = Menu.Item;

export function DropdownMenuContent(props: Menu.Popup.Props) {
  const container = React.useContext(VendorPortal);
  return <Menu.Portal container={container || undefined}>
    <Menu.Positioner align="end" sideOffset={8} className="vendor-account-menu-positioner">
      <Menu.Popup data-slot="dropdown-menu-content" {...props} />
    </Menu.Positioner>
  </Menu.Portal>;
}
