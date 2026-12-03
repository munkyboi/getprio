import { createElement } from "react";
import { notifications } from "@mantine/notifications";
import { customerNotifications } from "../customer/components/customerNotifications";
import { IconAlertCircle, IconCircleCheck } from "@tabler/icons-react";

export function showCustomerSuccess(title: string, message: string) {
  const notify = typeof document !== "undefined" && document.documentElement.hasAttribute("data-customer-theme")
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
  const notify = typeof document !== "undefined" && document.documentElement.hasAttribute("data-customer-theme")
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
