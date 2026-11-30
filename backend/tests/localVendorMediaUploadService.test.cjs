const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function loadService(servicePath, { storeLocal, createAsset, send } = {}) {
  const target = require.resolve(servicePath);
  const originals = new Map();
  const mocks = {
    "./localImageStorage": { storeLocalVendorMediaImage: storeLocal || (async () => null) },
    "./imageUploadPolicy": { assertImageUploadSize: async () => {} },
    "../config/env": { b2Region: "", b2S3Endpoint: "", b2BucketPublicBoard: "", b2KeyId: "", b2ApplicationKey: "", b2PublicBaseUrl: "" },
    "../repositories/publicBoardThemes": { createAsset: createAsset || (async (input) => ({ _id: "41", ...input })) },
    "@aws-sdk/client-s3": {
      PutObjectCommand: class PutObjectCommand { constructor(input) { this.input = input; } },
      S3Client: class S3Client { send(command) { return send?.(command); } },
    },
    "@aws-sdk/s3-request-presigner": { getSignedUrl: async () => "" },
  };
  for (const [request, exports] of Object.entries(mocks)) {
    const resolved = require.resolve(request, { paths: [path.dirname(target)] });
    originals.set(resolved, require.cache[resolved]);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  }
  try { delete require.cache[target]; return require(target); }
  finally {
    delete require.cache[target];
    for (const [resolved, original] of originals) {
      if (original) require.cache[resolved] = original;
      else delete require.cache[resolved];
    }
  }
}

for (const [name, servicePath, assetType] of [
  ["vendor location and service images", "../src/services/vendorMediaUploadService.js", "location"],
  ["public profile theme images", "../src/services/publicBoardThemeUploadService.js", "background"],
]) {
  test(`${name} use local storage without requiring B2 configuration`, async () => {
    const localCalls = [];
    const s3Calls = [];
    const service = loadService(servicePath, {
      storeLocal: async (input) => {
        localCalls.push(input);
        return { objectKey: "local-images/test-image", publicUrl: "http://127.0.0.1:5091/api/local-image-assets/abc" };
      },
      send: async (command) => s3Calls.push(command),
    });
    const fileBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const result = await service.uploadBinary({
      tenant: { _id: "9" }, location: { _id: "11", slug: "main" }, user: { _id: "5" },
      body: { fileName: "profile.png", contentType: "image/png", assetType },
      fileBuffer, assetType,
    });
    assert.equal(localCalls.length, 1);
    assert.equal(localCalls[0].user._id, "5");
    assert.deepEqual(localCalls[0].body, fileBuffer);
    assert.equal(s3Calls.length, 0);
    assert.equal(result.asset.publicUrl, "http://127.0.0.1:5091/api/local-image-assets/abc");
  });
}
