require("tsx/cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { ScrollArea } = require("../src/vendor/components/ui/scroll-area.tsx");

test("booking table viewport is keyboard reachable, labeled, and scrollable", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      ScrollArea,
      { horizontal: true, viewportProps: { role: "region", "aria-label": "Booking requests table", tabIndex: 0 } },
      React.createElement("table", { "aria-label": "Booking requests" }),
    ),
  );
  assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="region" aria-label="Booking requests table"/);
  assert.match(html, /tabindex="0"/);
  assert.match(html, /style="overflow:scroll" data-slot="scroll-area-viewport"/);
  assert.match(html, /<table aria-label="Booking requests"/);
});
