import { harnessIconKey, providerIconKey, providerIconPaths } from "../shared/provider-icon";

/** A small monochrome provider mark in the current text color. The name beside it is the label, so it is decorative. */
export function ProviderIcon({
  provider,
  harness,
  size = 14,
  className,
}: {
  provider?: string;
  harness?: string;
  size?: number;
  className?: string;
}) {
  const fromProvider = providerIconKey(provider);
  const key =
    fromProvider !== "generic" ? fromProvider : harness ? harnessIconKey(harness) : fromProvider;
  return (
    <svg
      className={className}
      data-provider-icon={key}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d={providerIconPaths[key]} />
    </svg>
  );
}
