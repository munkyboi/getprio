import { useEffect, useRef } from "react";
import QRCodeStyling from "qr-code-styling";
import { squareQrAppearance } from "../../../shared/qrAppearance";

type StyledQRCodeProps = {
  "aria-label"?: string;
  className?: string;
  size?: number;
  value: string;
};

export default function StyledQRCode({ "aria-label": ariaLabel, className, size = 192, value }: StyledQRCodeProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!containerRef.current) {
      return;
    }

    const renderSize = size * 4;
    const qrCode = new QRCodeStyling({
      type: "canvas",
      width: renderSize,
      height: renderSize,
      data: value,
      ...squareQrAppearance(renderSize),
    });

    containerRef.current.replaceChildren();
    qrCode.append(containerRef.current);
    const canvas = containerRef.current.querySelector("canvas");
    if (canvas) {
      canvas.style.display = "block";
      canvas.style.height = `${size}px`;
      canvas.style.width = `${size}px`;
    }

    return () => {
      containerRef.current?.replaceChildren();
    };
  }, [size, value]);

  return <div aria-label={ariaLabel} className={className} ref={containerRef} role={ariaLabel ? "img" : undefined} />;
}
