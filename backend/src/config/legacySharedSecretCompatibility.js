function useLegacySharedSecretCompatibility(source, dedicated) {
  if (source.LEGACY_SHARED_SECRET_COMPATIBILITY !== "true") return false;
  if (dedicated.some(([name]) => Boolean(source[name]))) {
    throw new Error("Legacy shared-secret compatibility requires all dedicated secret settings to be absent.");
  }
  process.emitWarning("Legacy shared-secret compatibility is enabled; migrate existing encrypted data and credentials before disabling it.");
  return true;
}

module.exports = { useLegacySharedSecretCompatibility };
