require("tsx/cjs");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { uploadVendorImage } = require("../src/vendor/vendorImageUploads.ts");
const {
  uploadLocationPaymentQr,
  uploadLocationMedia
} = require("../src/api/vendorDashboardOperations.ts");

const originalFetch = global.fetch;
function mockResponse(status, body) {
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

test("Vendor image uploads prepare oversized assets under the returned server policy and preserve QR preview bytes", async () => {
  const oldBitmap = global.createImageBitmap;
  const oldDocument = global.document;
  const original = new File([pngBytes(10_000)], "vendor cover.png", { type: "image/png", lastModified: 123 });
  const sent = [];
  let previewBlob;
  global.createImageBitmap = async () => ({ width: 100, height: 50, close() {} });
  global.document = {
    cookie: "",
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() { return { drawImage() {} }; },
        toBlob(resolve, type) { resolve(new Blob([Buffer.from("prepared-image-bytes")], { type })); }
      };
    }
  };
  global.fetch = async (url, options) => {
    if (String(url).endsWith("/public/upload-policy")) {
      return mockResponse(200, { maxImageUploadKb: 1, maxImageUploadBytes: 1024 });
    }
    sent.push({ url: String(url), options });
    return mockResponse(201, { asset: { publicUrl: "https://assets.example.test/vendor-cover.png" } });
  };

  try {
    await uploadVendorImage(original, prepared => uploadLocationPaymentQr("token", "tenant", "main", prepared), blob => {
      previewBlob = blob;
    });
    assert.equal(sent.length, 1);
    const [{ url, options }] = sent;
    assert.match(url, /location-payment-qrs\/uploads\/direct/);
    assert.match(url, /fileName=vendor%20cover\.png/);
    assert.equal(options.headers["Content-Type"], "image/png");
    assert.ok(options.body.size <= 1024);
    assert.equal(options.body.name, original.name);
    assert.equal(options.body.type, original.type);
    assert.equal(options.body.lastModified, original.lastModified);
    assert.deepEqual(Buffer.from(await options.body.arrayBuffer()), Buffer.from(await previewBlob.arrayBuffer()));
  } finally {
    global.fetch = originalFetch;
    global.createImageBitmap = oldBitmap;
    global.document = oldDocument;
  }
});

test("Vendor image upload path passes under-limit files through without decoding", async () => {
  const oldBitmap = global.createImageBitmap;
  const source = new File([pngBytes(64)], "branch.png", { type: "image/png" });
  let uploaded;
  global.createImageBitmap = async () => { throw new Error("under-limit images should not be decoded"); };
  global.fetch = async (url, options) => {
    if (String(url).endsWith("/public/upload-policy")) {
      return mockResponse(200, { maxImageUploadKb: 200, maxImageUploadBytes: 204800 });
    }
    uploaded = options.body;
    return mockResponse(201, { asset: { publicUrl: "https://assets.example.test/branch.png" } });
  };

  try {
    await uploadVendorImage(source, prepared => uploadLocationMedia("token", "tenant", "main", prepared));
    assert.equal(uploaded, source);
  } finally {
    global.fetch = originalFetch;
    global.createImageBitmap = oldBitmap;
  }
});

test("all Vendor image handlers use the shared prepared path and forward the QR preview callback", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/pages/VendorDashboardPage.tsx"), "utf8");
  assert.equal((source.match(/await uploadVendorImage\(/g) || []).length, 4);
  for (const handler of ["uploadBusinessProfileAsset", "uploadLocationImage", "uploadServiceImage", "uploadLocationPaymentQr"]) {
    const start = source.indexOf(`async function ${handler}(`);
    assert.ok(start >= 0, `${handler} must exist`);
    const next = source.indexOf("\n  async function ", start + 1);
    const body = source.slice(start, next < 0 ? undefined : next);
    assert.match(body, /await uploadVendorImage\(/, `${handler} must prepare the image`);
  }
  assert.match(source, /onUpload=\{\(file, onPrepared\)=>uploadLocationPaymentQr\(file, onPrepared\)\}/);
  assert.match(source, /async function uploadLocationPaymentQr\(file: File \| null, onPrepared\?: \(image: Blob\) => void\)/);
  assert.ok(/vendorDashboardOperations\.uploadLocationPaymentQr\([\s\S]*?preparedFile\s*\),\s*onPrepared\s*\)/.test(source), "QR handler must forward the prepared bytes to upload and preview");

  const qrSource = fs.readFileSync(path.resolve(__dirname, "../src/vendor/PaymentQrImageField.tsx"), "utf8");
  assert.ok(/onUpload\(next,\s*blob\s*=>\s*\{[\s\S]*?URL\.createObjectURL\(blob\)/.test(qrSource), "QR preview must use the prepared upload blob");
});
