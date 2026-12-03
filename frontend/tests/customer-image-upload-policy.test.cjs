require("tsx/cjs");

const test = require("node:test");
const assert = require("node:assert/strict");
const { customerAccountApi } = require("../src/api/customerAccount.ts");
const { showCustomerError, showCustomerSuccess } = require("../src/utils/customerNotifications.ts");
const { customerNotifications } = require("../src/customer/components/customerNotifications.ts");

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

function pngBytes(size) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x89504e47);
  bytes.set(Buffer.from("IHDR"), 12);
  view.setUint32(16, 100);
  view.setUint32(20, 50);
  return bytes;
}

test("Customer avatar and payment proof uploads resize to the current 200 KB policy", async () => {
  const prior = { fetch: global.fetch, document: global.document, createImageBitmap: global.createImageBitmap };
  const source = new File([pngBytes(220_000)], "customer image.png", { type: "image/png", lastModified: 123 });
  const sent = [];
  global.createImageBitmap = async () => ({ width: 100, height: 50, close() {} });
  global.document = {
    cookie: "",
    createElement() {
      return {
        getContext() { return { drawImage() {} }; },
        toBlob(resolve, type) { resolve(new Blob([pngBytes(150_000)], { type })); },
      };
    },
  };
  global.fetch = async (url, options) => {
    if (String(url).endsWith("/public/upload-policy")) {
      return response(200, { maxImageUploadKb: 200, maxImageUploadBytes: 204800 });
    }
    sent.push({ url: String(url), options });
    return response(201, { user: { id: "customer-1" }, proof: { objectKey: "proof-1" } });
  };

  try {
    await customerAccountApi.uploadAvatar("cookie-session", source);
    await customerAccountApi.uploadBookingPaymentProof("cookie-session", "booking-1", source);
    assert.equal(sent.length, 2);
    for (const { url, options } of sent) {
      assert.match(url, /fileName=customer%20image\.png/);
      assert.equal(options.body.name, source.name);
      assert.equal(options.body.type, source.type);
      assert.equal(options.body.lastModified, source.lastModified);
      assert.ok(options.body.size <= 204800);
      assert.equal(options.headers["Content-Type"], "image/png");
      assert.equal(options.credentials, "include");
    }
  } finally {
    Object.assign(global, prior);
  }
});

test("Customer image upload reports an unresizable image before sending it", async () => {
  const prior = { fetch: global.fetch, document: global.document, createImageBitmap: global.createImageBitmap };
  const source = new File([pngBytes(220_000)], "large.png", { type: "image/png" });
  let uploads = 0;
  global.createImageBitmap = async () => ({ width: 100, height: 50, close() {} });
  global.document = {
    cookie: "",
    createElement() {
      return {
        getContext() { return { drawImage() {} }; },
        toBlob(resolve, type) { resolve(new Blob([pngBytes(220_000)], { type })); },
      };
    },
  };
  global.fetch = async (url) => {
    if (String(url).endsWith("/public/upload-policy")) {
      return response(200, { maxImageUploadKb: 200, maxImageUploadBytes: 204800 });
    }
    uploads += 1;
    return response(201, {});
  };

  try {
    await assert.rejects(customerAccountApi.uploadAvatar("cookie-session", source), /cannot fit the current 200 KB limit/);
    assert.equal(uploads, 0);
  } finally {
    Object.assign(global, prior);
  }
});

test("Customer upload feedback reaches the mounted Customer toast manager", () => {
  const priorDocument = global.document;
  const priorShow = customerNotifications.show;
  const shown = [];
  global.document = { documentElement: { hasAttribute(name) { return name === "data-customer-theme"; } } };
  customerNotifications.show = (options) => { shown.push(options); return "toast-id"; };
  try {
    showCustomerError("This image cannot fit the current 200 KB limit.", "Could not upload profile photo");
    showCustomerSuccess("Profile photo updated", "Saved");
    assert.deepEqual(shown.map(({ title, message, color }) => ({ title, message, color })), [
      { title: "Could not upload profile photo", message: "This image cannot fit the current 200 KB limit.", color: "red" },
      { title: "Profile photo updated", message: "Saved", color: "teal" },
    ]);
  } finally {
    customerNotifications.show = priorShow;
    global.document = priorDocument;
  }
});
