import { createElement } from "react";
import { notifications } from "@mantine/notifications";
import { customerNotifications } from "../customer/components/customerNotifications";
import { IconAlertCircle, IconCircleCheck } from "@tabler/icons-react";

function isCustomerSurface() {
  return typeof document !== "undefined" && document.documentElement.dataset.customerTheme !== undefined;
}

export function showCustomerSuccess(title: string, message: string) {
  const notify = isCustomerSurface()
    ? customerNotifications.show
    : notifications.show;
  notify({
    className: "getprio-notification getprio-notification--success",
    color: "teal",
    icon: createElement(IconCircleCheck, { size: 20 }),
    title,
    message
  });
}

export function showCustomerError(message: string, title = "Could not complete that action") {
  const notify = isCustomerSurface()
    ? customerNotifications.show
    : notifications.show;
  notify({
    className: "getprio-notification getprio-notification--error",
    color: "red",
    icon: createElement(IconAlertCircle, { size: 20 }),
    title,
    message
  });
}
