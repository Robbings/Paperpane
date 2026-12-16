import type { CSSProperties } from "react";
import { Icon } from "@/ui/components";
import { providerBrands } from "@/ai/model-providers";
import marks from "./provider-icons.json";

/** Local SVG artwork from models.dev and Lobe Icons (MIT); no third-party image requests. */
export function ProviderLogo({
  brand,
  size = "md",
}: {
  brand?: string;
  size?: "sm" | "md" | "lg";
}) {
  const info = providerBrands.find((p) => p.id === brand);
  const svg = brand === "antigravity"
    ? '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M1 19 9 5q3-5 6 0l8 14-6-3-5-9-5 9zM9 18l3-6 3 6z"/></svg>'
    : marks[brand as keyof typeof marks];
  return (
    <span
      className="pp-provider-logo"
      data-size={size}
      style={
        {
          "--provider-ink": info?.color ?? "var(--pp-accent)",
          "--provider-mark": svg
            ? `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
            : undefined,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      {svg ? (
        <span className="pp-provider-logo__mark" />
      ) : (
        <Icon name="sliders" size={23} />
      )}
    </span>
  );
}
