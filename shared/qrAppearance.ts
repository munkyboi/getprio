export function squareQrAppearance(size: number) {
  return {
    // Leave four quiet modules even for the smallest QR symbol.
    margin: Math.ceil(size * 0.14),
    image: "/logo.svg",
    qrOptions: { errorCorrectionLevel: "H" },
    dotsOptions: { color: "#000000", type: "square" },
    cornersSquareOptions: { color: "#000000", type: "square" },
    cornersDotOptions: { color: "#000000", type: "square" },
    backgroundOptions: { color: "#ffffff" },
    imageOptions: {
      crossOrigin: "anonymous",
      hideBackgroundDots: true,
      imageSize: 0.22,
      margin: Math.ceil(size / 80),
      saveAsBlob: true,
    },
  } as const;
}
